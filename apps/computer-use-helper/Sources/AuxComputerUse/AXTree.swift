import AppKit
import ApplicationServices
import Foundation

/// Accessibility reads: element descriptors, the indented outline (`ax.text`) and its diff.
enum AX {
    static let skippedRoles: Set<String> = ["AXScrollBar", "AXSplitter", "AXGrowArea"]
    static let skippedSubroles: Set<String> = ["AXCloseButton", "AXMinimizeButton", "AXZoomButton", "AXFullScreenButton"]
    /// The daemon stores large results separately when they exceed the model's input budget.
    static let maxDepth = 128, maxNodes = 50_000, maxBytes = 4 * 1024 * 1024, maxValue = 100_000
    /// Keep a stalled main-thread walk inside the daemon's request deadline.
    static let maxWalk: TimeInterval = 10

    static func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
        return value as? T
    }

    static func string(_ element: AXUIElement, _ name: String) -> String? {
        guard let value: CFTypeRef = attribute(element, name) else { return nil }
        if let text = value as? String { return text.isEmpty ? nil : text }
        if let url = value as? URL { return url.absoluteString }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }

    static func isSecure(role: String?, subrole: String?) -> Bool {
        AXActions.isSecure(role: role, subrole: subrole)
    }

    static func isSecure(_ element: AXUIElement) -> Bool {
        let values = AXActions.read(element, [kAXRoleAttribute, kAXSubroleAttribute])
        return isSecure(role: AXActions.text(values[kAXRoleAttribute]), subrole: AXActions.text(values[kAXSubroleAttribute]))
    }

    static func isCatalyst(_ application: AXUIElement) -> Bool {
        (attribute(application, "_AXExhibitsMacCatalystBehavior") as Bool?) == true
    }

    /// Roles whose text may live only in WebKit/Mail/Notes/PDFKit text-marker or visible-range
    /// parameterized attributes when plain `AXValue` is empty or unsupported.
    static let markerTextRoles: Set<String> = ["AXTextArea", "AXTextField", "AXComboBox", "AXSearchField", "AXStaticText"]

    static func supportsMarkerTextFallback(role: String?, subrole: String?, hasChildren: Bool) -> Bool {
        if subrole == "AXContentEditable" { return true }
        guard let role else { return false }
        if markerTextRoles.contains(role) { return true }
        // Only fall back on AXWebArea when it exposes no child elements (e.g. PDFKit or marker-only web view)
        // so populated web pages never duplicate their entire document into the root AXWebArea value.
        return role == "AXWebArea" && !hasChildren
    }

    struct MarkerTextIO {
        let copyAttribute: (AXUIElement, String) -> CFTypeRef?
        let copyParameterized: (AXUIElement, String, CFTypeRef) -> CFTypeRef?

        static let live = MarkerTextIO(
            copyAttribute: { element, name in
                var value: CFTypeRef?
                return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
            },
            copyParameterized: { element, name, parameter in
                var value: CFTypeRef?
                return AXUIElementCopyParameterizedAttributeValue(element, name as CFString, parameter, &value) == .success ? value : nil
            }
        )
    }

    /// Reads text when plain `AXValue` is empty or unavailable: first full text via `AXTextMarkerRange`
    /// (`AXTextMarkerRangeForUIElement` or `AXStartTextMarker`/`AXEndTextMarker` → `AXStringForTextMarkerRange`
    /// / `AXAttributedStringForTextMarkerRange`), then visible text via `AXVisibleCharacterRange` → `AXStringForRange`.
    /// Callers must never invoke this on a secure field (`AX.isSecure`).
    static func fallbackText(of element: AXUIElement, io: MarkerTextIO = .live) -> String? {
        if let text = textMarkerRangeString(of: element, io: io), !text.isEmpty { return text }
        if let text = visibleCharacterRangeString(of: element, io: io), !text.isEmpty { return text }
        return nil
    }

    static func textMarkerRangeString(of element: AXUIElement, io: MarkerTextIO = .live) -> String? {
        let markerRange: CFTypeRef?
        if let direct = io.copyParameterized(element, "AXTextMarkerRangeForUIElement", element) {
            markerRange = direct
        } else if let start = io.copyAttribute(element, "AXStartTextMarker"),
                  let end = io.copyAttribute(element, "AXEndTextMarker") {
            markerRange = io.copyParameterized(element, "AXTextMarkerRangeForUnorderedTextMarkers", [start, end] as CFArray)
        } else {
            markerRange = nil
        }
        guard let markerRange else { return nil }
        if let text = io.copyParameterized(element, "AXStringForTextMarkerRange", markerRange) as? String, !text.isEmpty {
            return text
        }
        if let attributed = io.copyParameterized(element, "AXAttributedStringForTextMarkerRange", markerRange) as? NSAttributedString,
           !attributed.string.isEmpty {
            return attributed.string
        }
        return nil
    }

    static func visibleCharacterRangeString(of element: AXUIElement, io: MarkerTextIO = .live) -> String? {
        guard let raw = io.copyAttribute(element, kAXVisibleCharacterRangeAttribute),
              CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
        let axRange = raw as! AXValue
        var range = CFRange()
        guard AXValueGetValue(axRange, .cfRange, &range), range.length > 0 else { return nil }
        guard let text = io.copyParameterized(element, kAXStringForRangeParameterizedAttribute, axRange) as? String,
              !text.isEmpty else { return nil }
        return text
    }

    private static let sfSymbolLock = NSLock()
    private static var sfSymbolCache: [String: Bool] = [:]

    /// Verifies whether `candidate` is an exact Apple SF Symbol name using AppKit's system symbol catalog
    /// (memoized). Rejects arbitrary UI identifiers like `_NS:42`, UUIDs, or camelCase identifiers.
    static func sfSymbolName(from candidate: String?, isValidSymbol: (String) -> Bool = liveIsSystemSymbol) -> String? {
        guard let raw = candidate?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty, raw.count <= 80,
              !raw.hasPrefix("."), !raw.hasSuffix("."), !raw.contains(".."),
              raw.unicodeScalars.allSatisfy({
                  ($0.value >= 0x61 && $0.value <= 0x7A) ||
                  ($0.value >= 0x30 && $0.value <= 0x39) ||
                  $0.value == 0x2E
              }) else { return nil }
        return isValidSymbol(raw) ? raw : nil
    }

    static func liveIsSystemSymbol(_ name: String) -> Bool {
        if let cached = sfSymbolLock.withLock({ sfSymbolCache[name] }) { return cached }
        let valid = NSImage(systemSymbolName: name, accessibilityDescription: nil) != nil
        sfSymbolLock.withLock {
            if sfSymbolCache.count > 2048 { sfSymbolCache.removeAll() }
            sfSymbolCache[name] = valid
        }
        return valid
    }

    private static let targetAttributes = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute,
        kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXIdentifierAttribute,
    ]
    private static let treeAttributes = targetAttributes + [kAXChildrenAttribute]

    /// `{targetId?, role?, subrole?, title?, description?, value?, placeholder?, identifier?}`; a secure
    /// field's value (`AXSecureTextField`, macOS's own password field) is never read.
    static func target(_ element: AXUIElement, read: (AXUIElement, [String]) -> [String: Any] = AXActions.read) -> JSON {
        let values = read(element, targetAttributes)
        let role = AXActions.text(values[kAXRoleAttribute])
        let subrole = AXActions.text(values[kAXSubroleAttribute])
        var target: JSON = [:]
        target["role"] = role
        target["subrole"] = subrole
        target["title"] = AXActions.text(values[kAXTitleAttribute])
        target["description"] = AXActions.text(values[kAXDescriptionAttribute])
        target["placeholder"] = AXActions.text(values[kAXPlaceholderValueAttribute])
        target["identifier"] = AXActions.text(values[kAXIdentifierAttribute])
        if !isSecure(role: role, subrole: subrole),
           let value = AXActions.text(read(element, [kAXValueAttribute])[kAXValueAttribute]) {
            target["value"] = String(value.prefix(maxValue))
        }
        return target
    }

    static func element(at point: CGPoint) -> AXUIElement? {
        var element: AXUIElement?
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.25)
        return AXUIElementCopyElementAtPosition(system, Float(point.x), Float(point.y), &element) == .success ? element : nil
    }

    static func focusedElement() -> AXUIElement? {
        attribute(AXUIElementCreateSystemWide(), kAXFocusedUIElementAttribute)
    }

    static func isTextControl(_ role: String?, subrole: String? = nil) -> Bool {
        if subrole == "AXContentEditable" { return true }
        guard let role else { return false }
        return role == "AXSecureTextField" || AXActions.textRoles.contains(role)
    }

    static func distinctTextFocus(_ candidate: AXUIElement?, from reported: AXUIElement?, inWindow: (AXUIElement) -> Bool,
                                  role: (AXUIElement) -> String? = { AX.string($0, kAXRoleAttribute) }) -> AXUIElement? {
        guard let candidate, reported.map({ CFEqual($0, candidate) }) != true, inWindow(candidate), isTextControl(role(candidate)) else { return nil }
        return candidate
    }

    struct DetachedEditor {
        let element: AXUIElement
        let windowID: CGWindowID
        let bounds: CGRect
        let parentWindowID: CGWindowID?
    }

    static func verifiedTextFocus(_ appFocus: AXUIElement?, confirmed: AXUIElement?, pid: pid_t,
                                  elementPID: (AXUIElement) -> pid_t = AX.pid,
                                  role: (AXUIElement) -> String? = { AX.string($0, kAXRoleAttribute) }) -> AXUIElement? {
        guard let appFocus, let confirmed, CFEqual(appFocus, confirmed), elementPID(appFocus) == pid,
              isTextControl(role(appFocus)) else { return nil }
        return appFocus
    }

    /// A foreground field can have its own WindowServer surface and no AXFocusedWindow (such as Finder's inline
    /// rename field). Give that surface its own scope only when repeated app focus and the WindowServer agree on
    /// its identity, and identify its enclosing AXMainWindow when its bounds lie inside that window.
    static func detachedEditor(pid: pid_t, matching expected: (element: AXUIElement, windowID: CGWindowID)? = nil) -> DetachedEditor? {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
        let application = AXUIElementCreateApplication(pid)
        func currentEditor() -> (element: AXUIElement, id: CGWindowID)? {
            let window: AXUIElement? = attribute(application, kAXFocusedWindowAttribute)
            guard window == nil, let element: AXUIElement = attribute(application, kAXFocusedUIElementAttribute),
                  AX.pid(element) == pid, isTextControl(string(element, kAXRoleAttribute)), let id = AXActions.windowId(of: element),
                  let parent: AXUIElement = attribute(element, kAXParentAttribute), AX.pid(parent) == pid,
                  string(parent, kAXRoleAttribute) == "AXApplication" else { return nil }
            let owner: AXUIElement? = attribute(element, kAXWindowAttribute)
            return owner == nil ? (element, id) : nil
        }
        func sameField(_ element: AXUIElement, as confirmed: AXUIElement, windowID: CGWindowID) -> Bool {
            if verifiedTextFocus(element, confirmed: confirmed, pid: pid) != nil { return true }
            // AX can recreate a reference to the editor. The owner, exact surface and field identity must still agree.
            return AX.pid(element) == pid && AXActions.windowId(of: element) == windowID &&
                AXActions.Fingerprint(element) == AXActions.Fingerprint(confirmed)
        }
        guard let initial = currentEditor(), let bounds = AXActions.windowBounds(initial.id, pid: pid),
              bounds.width > 0, bounds.height > 0, let refreshed = currentEditor(), refreshed.id == initial.id,
              sameField(initial.element, as: refreshed.element, windowID: initial.id),
              NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { return nil }
        if let expected, expected.windowID != refreshed.id || !sameField(expected.element, as: refreshed.element, windowID: refreshed.id) { return nil }
        var parentWindowID: CGWindowID?
        if let mainWindow: AXUIElement = attribute(application, kAXMainWindowAttribute), AX.pid(mainWindow) == pid,
           let mainID = AXActions.windowId(of: mainWindow), mainID != refreshed.id,
           let mainBounds = AXActions.windowBounds(mainID, pid: pid),
           mainBounds.contains(CGPoint(x: bounds.midX, y: bounds.midY)) {
            parentWindowID = mainID
        }
        return DetachedEditor(element: refreshed.element, windowID: refreshed.id, bounds: bounds, parentWindowID: parentWindowID)
    }

    static func pid(_ element: AXUIElement) -> pid_t {
        var pid: pid_t = 0
        AXUIElementGetPid(element, &pid)
        return pid
    }

    /// A field editor can be focused without appearing among a window's AXChildren. Its own window or parent
    /// links still have to lead to the exact window before it can be shown as one of that window's controls.
    static func belongsToWindow(_ element: AXUIElement, window: AXUIElement, pid: pid_t, windowID: CGWindowID? = nil,
                                elementPID: (AXUIElement) -> pid_t = AX.pid,
                                serverWindow: (AXUIElement) -> CGWindowID? = AXActions.windowId(of:),
                                link: (AXUIElement, String) -> AXUIElement? = { AXActions.attribute($0, $1) }) -> Bool {
        var next: AXUIElement? = element
        var seen = Set<AXKey>()
        while let current = next, elementPID(current) == pid, seen.insert(AXKey(element: current)).inserted {
            if CFEqual(current, window) { return true }
            if let windowID, serverWindow(current) == windowID { return true }
            if let owner = link(current, kAXWindowAttribute), !CFEqual(owner, current) {
                next = owner
                continue
            }
            if let top = link(current, kAXTopLevelUIElementAttribute), CFEqual(top, window) { return true }
            next = link(current, kAXParentAttribute)
        }
        return false
    }

    static func keyboardFocusMatches(_ reported: AXUIElement?, window: AXUIElement, allowRelated: Bool,
                                     focused: () -> AXUIElement?, owns: (AXUIElement) -> Bool) -> Bool {
        if let reported, CFEqual(reported, window) { return true }
        guard allowRelated, let current = reported ?? focused() else { return false }
        // A reported sibling window takes precedence over a control that might still reflect the old focus.
        return owns(current)
    }

    /// Whether `left` and `right` are the same element or one is an ancestor of the other (cycle-checked walk up
    /// `AXParent`, stopping before `AXWindow`/`AXApplication`). Allows AppKit field editors or container-hosted
    /// editors when verifying an explicitly targeted control's keyboard focus.
    static func relatedElements(_ left: AXUIElement, _ right: AXUIElement,
                                parent: (AXUIElement) -> AXUIElement? = { AXActions.attribute($0, kAXParentAttribute) },
                                role: (AXUIElement) -> String? = { AX.string($0, kAXRoleAttribute) }) -> Bool {
        if CFEqual(left, right) { return true }
        func isAncestor(_ ancestor: AXUIElement, of node: AXUIElement) -> Bool {
            var current: AXUIElement? = node
            var seen: Set<AXKey> = []
            while let next = current.flatMap(parent), seen.insert(AXKey(element: next)).inserted {
                if CFEqual(next, ancestor) { return true }
                if let r = role(next), r == "AXWindow" || r == "AXApplication" { return false }
                current = next
            }
            return false
        }
        return isAncestor(left, of: right) || isAncestor(right, of: left)
    }

    #if AUX_RIG_START
    /// Failure metadata for the already granted test rig. Never reads titles or values.
    static func focusDiagnostic(_ element: AXUIElement?, pid: pid_t) -> JSON? {
        guard let element else { return nil }
        let actualPID = AX.pid(element)
        guard actualPID == pid else { return ["pid": actualPID] }
        func describe(_ node: AXUIElement) -> JSON {
            var data: JSON = [:]
            data["role"] = AX.string(node, kAXRoleAttribute)
            data["subrole"] = AX.string(node, kAXSubroleAttribute)
            data["windowId"] = AXActions.windowId(of: node).map { Int($0) }
            return data
        }
        var data = describe(element)
        data["pid"] = actualPID
        if let parent: AXUIElement = AXActions.attribute(element, kAXParentAttribute), AX.pid(parent) == pid { data["parent"] = describe(parent) }
        if let owner: AXUIElement = AXActions.attribute(element, kAXWindowAttribute), AX.pid(owner) == pid { data["owner"] = describe(owner) }
        return data
    }
    #endif

    struct Tree {
        var text = ""
        var bytes = 0
        var nodes = 0
        var url: String?
        var hasText = false
        var truncated: String?
    }

    /// Depth-first outline of a window: `AXRole subrole="…" title="…" …`, static text as bare lines.
    static func tree(of window: AXUIElement) -> Tree {
        tree(of: window, deadline: Date().addingTimeInterval(maxWalk))
    }

    static func tree(of window: AXUIElement, deadline: Date, messagingTimeout: Float? = nil,
                     read: (AXUIElement, [String]) -> [String: Any] = AXActions.read,
                     fallbackText: (AXUIElement) -> String? = { AX.fallbackText(of: $0) },
                     isSystemSymbol: (String) -> Bool = liveIsSystemSymbol) -> Tree {
        var tree = Tree()
        var lines: [String] = []
        func visit(_ element: AXUIElement, _ depth: Int) {
            guard tree.truncated == nil else { return }
            if Date() > deadline { tree.truncated = "time"; return }
            if depth > maxDepth { tree.truncated = "depth"; return }
            if tree.nodes >= maxNodes { tree.truncated = "nodes"; return }
            if tree.bytes >= maxBytes { tree.truncated = "bytes"; return }
            if let messagingTimeout {
                let remaining = Float(deadline.timeIntervalSinceNow)
                guard remaining > 0 else { tree.truncated = "time"; return }
                AXUIElementSetMessagingTimeout(element, min(messagingTimeout, max(0.05, remaining)))
            }
            tree.nodes += 1
            let values = read(element, treeAttributes)
            let role = AXActions.text(values[kAXRoleAttribute]) ?? "AXUnknown"
            let subrole = AXActions.text(values[kAXSubroleAttribute])
            if skippedRoles.contains(role) || subrole.map(skippedSubroles.contains) == true { return }
            let children = values[kAXChildrenAttribute] as? [AXUIElement] ?? []
            let secure = isSecure(role: role, subrole: subrole)
            let needsURL = role == "AXWebArea" && tree.url == nil
            var value: String?
            if !secure || needsURL {
                let extraNames = (!secure && needsURL) ? [kAXValueAttribute, kAXURLAttribute]
                    : !secure ? [kAXValueAttribute] : [kAXURLAttribute]
                let extra = read(element, extraNames)
                if needsURL { tree.url = AXActions.text(extra[kAXURLAttribute]) }
                if !secure {
                    var rawValue = AXActions.text(extra[kAXValueAttribute])
                    if rawValue == nil, supportsMarkerTextFallback(role: role, subrole: subrole, hasChildren: !children.isEmpty),
                       role != "AXStaticText" || (AXActions.text(values[kAXTitleAttribute]) == nil && AXActions.text(values[kAXDescriptionAttribute]) == nil) {
                        rawValue = fallbackText(element)
                    }
                    value = rawValue.map { String($0.prefix(maxValue)) }
                }
            }
            let line = describe(values: values, role: role, subrole: subrole, value: value, isSystemSymbol: isSystemSymbol)
            if let line {
                if role == "AXStaticText" || line.contains(" value=\"") { tree.hasText = true }
                let indented = String(repeating: "  ", count: depth) + line
                lines.append(indented)
                tree.bytes += indented.utf8.count + 1
            }
            for child in children { visit(child, line == nil ? depth : depth + 1) }
        }
        visit(window, 0)
        if let reason = tree.truncated { lines.append("… AX tree truncated (\(reason))") }
        tree.text = lines.joined(separator: "\n")
        return tree
    }

    private static func describe(values: [String: Any], role: String, subrole: String?, value: String?,
                                 isSystemSymbol: (String) -> Bool = liveIsSystemSymbol) -> String? {
        if role == "AXStaticText" { return value.map(oneLine) }
        let title = AXActions.text(values[kAXTitleAttribute])
        let description = AXActions.text(values[kAXDescriptionAttribute])
        let identifier = AXActions.text(values[kAXIdentifierAttribute])
        let symbol = (title == nil && description == nil) ? sfSymbolName(from: identifier, isValidSymbol: isSystemSymbol) : nil
        let fields: [(String, String?)] = [
            ("subrole", subrole), ("title", title),
            ("description", description), ("symbol", symbol), ("value", value),
            ("placeholder", AXActions.text(values[kAXPlaceholderValueAttribute])), ("identifier", identifier),
        ]
        let parts = fields.compactMap { key, text in text.map { "\(key)=\"\(escape($0))\"" } }
        // Bare structural groups add only noise.
        if parts.isEmpty, ["AXGroup", "AXUnknown", "AXLayoutArea", "AXLayoutItem"].contains(role) { return nil }
        return ([role] + parts).joined(separator: " ")
    }

    private static func oneLine(_ text: String) -> String { text.replacingOccurrences(of: "\n", with: " ") }
    private static func escape(_ text: String) -> String {
        oneLine(text).replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
    }

    /// Line diff against the previous outline: removed lines as `- …`, added lines as `+ …`, in order.
    static func diff(from previous: String, to current: String) -> String {
        var old: [Substring: Int] = [:]
        previous.split(separator: "\n").forEach { old[$0, default: 0] += 1 }
        var added: [String] = []
        for line in current.split(separator: "\n") {
            if let count = old[line], count > 0 { old[line] = count - 1 } else { added.append("+ " + line) }
        }
        let removed = previous.split(separator: "\n").filter { line in
            guard let count = old[line], count > 0 else { return false }
            old[line] = count - 1
            return true
        }.map { "- " + $0 }
        return (removed + added).joined(separator: "\n")
    }
}
