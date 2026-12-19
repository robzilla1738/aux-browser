import ApplicationServices
import Foundation

/// Low-level Accessibility operations for hosts that already manage their own AX elements.
/// For session-scoped inspection and actions, prefer ComputerSession.
public enum Accessibility {
    public static func isSecure(role: String?, subrole: String?) -> Bool {
        subrole == "AXSecureTextField" || role == "AXSecureTextField"
    }

    /// The actions the actuator offers, by their AX names.
    public static let actions: [String: String] = [
        "press": kAXPressAction, "confirm": kAXConfirmAction, "increment": kAXIncrementAction, "decrement": kAXDecrementAction,
        "showMenu": kAXShowMenuAction, "pick": kAXPickAction, "cancel": kAXCancelAction,
        "open": "AXOpen", "scrollToVisible": "AXScrollToVisible",
    ]
    private static let actionsByAXName = Dictionary(uniqueKeysWithValues: actions.map { ($1, $0) })
    public static let fingerprintAttributes = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXIdentifierAttribute, kAXTitleAttribute, kAXDescriptionAttribute,
    ]
    public static let valueActions: Set<String> = ["setValue", "replaceText"]
    /// Actions that set one boolean attribute: keyboard focus, selection, and an outline row's disclosure.
    public static let stateActions: [String: (attribute: String, value: Bool)] = [
        "focus": (kAXFocusedAttribute, true), "select": (kAXSelectedAttribute, true),
        "expand": (kAXDisclosingAttribute, true), "collapse": (kAXDisclosingAttribute, false),
    ]
    /// A page in one direction: the app's own page action where it has one, else its scroll bar's value.
    public static let scrollActions: [String: (page: String, vertical: Bool, forward: Bool)] = [
        "scrollUp": ("AXScrollUpByPage", true, false), "scrollDown": ("AXScrollDownByPage", true, true),
        "scrollLeft": ("AXScrollLeftByPage", false, false), "scrollRight": ("AXScrollRightByPage", false, true),
    ]
    public static let allActions: Set<String> = Set(actions.keys).union(valueActions).union(stateActions.keys).union(scrollActions.keys)
    public static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField", "AXContentEditable"]
    public static func isTextRole(_ role: String?, subrole: String? = nil) -> Bool {
        if let subrole, subrole == "AXContentEditable" { return true }
        return role.map(textRoles.contains) == true
    }
    public static let selectRoles: Set<String> = ["AXRow", "AXCell", "AXRadioButton"]

    /// What identifies an element between its snapshot and the action. The value is left out on
    /// purpose: typing into a field changes it, and the field is still the same target.
    public struct Fingerprint: Equatable {
        public var role: String?, subrole: String?, identifier: String?, title: String?, description: String?

        public init(role: String? = nil, subrole: String? = nil, identifier: String? = nil, title: String? = nil, description: String? = nil) {
            self.role = role
            self.subrole = subrole
            self.identifier = identifier
            self.title = title
            self.description = description
        }

        /// From attributes already read in one batch (`Accessibility.read`).
        public init(_ values: [String: Any]) {
            self.init(role: text(values[kAXRoleAttribute]), subrole: text(values[kAXSubroleAttribute]), identifier: text(values[kAXIdentifierAttribute]),
                      title: text(values[kAXTitleAttribute]), description: text(values[kAXDescriptionAttribute]))
        }

        public var isSecure: Bool { Accessibility.isSecure(role: role, subrole: subrole) }

        public init(_ element: AXUIElement, read: (AXUIElement, [String]) -> [String: Any] = Accessibility.read) {
            self.init(read(element, Accessibility.fingerprintAttributes))
        }
    }

    /// The actions offered for an element: its own AX actions the actuator knows, value edits when its
    /// value is settable (replaceText only for text controls), the boolean attributes it lets be set
    /// (`settable`), and the directions it can scroll (`scrolls`: "vertical", "horizontal").
    public static func offered(axActions: [String], role: String?, subrole: String? = nil, valueSettable: Bool, settable: Set<String> = [], scrolls: Set<String> = []) -> [String] {
        var offered = axActions.compactMap { actionsByAXName[$0] }
        // Scrolling into view is for a control that can then be used, not for every label.
        if offered == ["scrollToVisible"] { offered = [] }
        let textControl = isTextRole(role, subrole: subrole)
        if valueSettable {
            offered.append("setValue")
            if textControl { offered.append("replaceText") }
        }
        if settable.contains(kAXFocusedAttribute), textControl { offered.append("focus") }
        if settable.contains(kAXSelectedAttribute), let role, selectRoles.contains(role) { offered.append("select") }
        if settable.contains(kAXDisclosingAttribute) { offered += ["expand", "collapse"] }
        for name in ["scrollUp", "scrollDown", "scrollLeft", "scrollRight"] {
            let scroll = scrollActions[name]!
            if axActions.contains(scroll.page) || scrolls.contains(scroll.vertical ? "vertical" : "horizontal") { offered.append(name) }
        }
        return offered
    }

    /// Roles whose value is never the user's to set, so the walk skips `AXUIElementIsAttributeSettable(AXValue)`.
    /// `AXContentEditable` subroles bypass this set so rich-text `AXGroup` editors stay editable.
    public static let fixedValueRoles: Set<String> = [
        "AXStaticText", "AXImage", "AXMenuItem", "AXMenuBarItem", "AXMenu", "AXHeading", "AXWindow", "AXToolbar",
        "AXButton", "AXLink", "AXGroup", "AXRow", "AXCell", "AXTable", "AXOutline", "AXList",
        "AXScrollArea", "AXWebArea", "AXSplitGroup", "AXTabGroup", "AXSheet", "AXPopover",
        "AXMenuBar", "AXRadioGroup", "AXApplication", "AXColumn", "AXDisclosureTriangle",
        "AXLayoutArea", "AXLayoutItem",
    ]
    /// Avoid an extra round trip for roles without user-triggerable actions.
    public static let passiveActionRoles: Set<String> = [
        "AXHeading", "AXColumn", "AXToolbar", "AXSplitGroup", "AXTabGroup", "AXMenuBar",
        "AXRadioGroup", "AXLayoutArea", "AXLayoutItem", "AXWebArea", "AXTable", "AXOutline", "AXApplication",
    ]

    /// What `offered` needs from a live element, read only for the roles that can have it.
    public static func offered(_ element: AXUIElement, role: String?, subrole: String? = nil, labelled: Bool = true) -> [String] {
        var settable: Set<String> = [], scrolls: Set<String> = []
        let textControl = isTextRole(role, subrole: subrole)
        if let role {
            if textControl, isSettable(element, kAXFocusedAttribute) { settable.insert(kAXFocusedAttribute) }
            if selectRoles.contains(role), isSettable(element, kAXSelectedAttribute) { settable.insert(kAXSelectedAttribute) }
            if (role == "AXRow" || role == "AXDisclosureTriangle"), isSettable(element, kAXDisclosingAttribute) { settable.insert(kAXDisclosingAttribute) }
            if role == "AXScrollArea" {
                let bars = read(element, [kAXVerticalScrollBarAttribute, kAXHorizontalScrollBarAttribute])
                if let bar = bars[kAXVerticalScrollBarAttribute], CFGetTypeID(bar as AnyObject) == AXUIElementGetTypeID(),
                   isSettable(bar as! AXUIElement, kAXValueAttribute) { scrolls.insert("vertical") }
                if let bar = bars[kAXHorizontalScrollBarAttribute], CFGetTypeID(bar as AnyObject) == AXUIElementGetTypeID(),
                   isSettable(bar as! AXUIElement, kAXValueAttribute) { scrolls.insert("horizontal") }
            }
        }
        let contentEditable = subrole == "AXContentEditable"
        let editable = !contentEditable && role.map(fixedValueRoles.contains) == true ? false : valueSettable(element)
        let skipActions: Bool
        if let role {
            if passiveActionRoles.contains(role) {
                skipActions = true
            } else if role == "AXStaticText" && subrole == nil {
                skipActions = true
            } else if role == "AXGroup" && subrole == nil && !labelled {
                skipActions = true
            } else {
                skipActions = false
            }
        } else {
            skipActions = false
        }
        let axNames = skipActions ? [] : actionNames(element)
        return offered(axActions: axNames, role: role, subrole: subrole, valueSettable: editable, settable: settable, scrolls: scrolls)
    }

    public static func isSettable(_ element: AXUIElement, _ name: String) -> Bool {
        var settable: DarwinBoolean = false
        return AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success && settable.boolValue
    }

    /// A scroll area's bar in one direction, when it has one whose position can be set.
    public static func scrollBar(_ area: AXUIElement, vertical: Bool) -> AXUIElement? {
        guard let bar: AXUIElement = attribute(area, vertical ? kAXVerticalScrollBarAttribute : kAXHorizontalScrollBarAttribute),
              isSettable(bar, kAXValueAttribute) else { return nil }
        return bar
    }

    /// The share of a scroll bar's range that one page covers: the visible length over the content's.
    public static func pageFraction(visible: CGFloat, content: CGFloat) -> Double {
        guard visible > 0, content > visible else { return 1 }
        return min(1, Double(visible / (content - visible)) * 0.9)
    }

    /// A value as the attribute holds it: a number where the control's value is one (sliders, scroll
    /// bars, checkboxes), else the text. nil when a number is needed and the text isn't one.
    public static func typed(_ text: String, like current: CFTypeRef?) -> CFTypeRef? {
        guard current is NSNumber else { return text as CFString }
        return Double(text.trimmingCharacters(in: .whitespaces)).map { NSNumber(value: $0) }
    }

    /// The AX window whose frame is the CGWindowList window's bounds (to within a point), by public APIs only.
    public static func pick(_ frames: [CGRect], bounds: CGRect) -> Int? {
        let matching = frames.indices.filter {
            abs(frames[$0].minX - bounds.minX) <= 1 && abs(frames[$0].minY - bounds.minY) <= 1 &&
            abs(frames[$0].width - bounds.width) <= 1 && abs(frames[$0].height - bounds.height) <= 1
        }
        return matching.count == 1 ? matching[0] : nil
    }

    /// Several attributes in one round trip to the app (a walk of a large window is mostly round trips).
    /// Attributes the element lacks are left out.
    public static func read(_ element: AXUIElement, _ names: [String]) -> [String: Any] {
        var values: CFArray?
        guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &values) == .success, let list = values as? [Any], list.count == names.count else { return [:] }
        var out: [String: Any] = [:]
        for (name, value) in zip(names, list) {
            // A missing attribute comes back as an AXValue holding its error.
            let object = value as AnyObject
            if CFGetTypeID(object) == AXValueGetTypeID(), AXValueGetType(object as! AXValue) == .axError { continue }
            if object is NSNull { continue }
            out[name] = value
        }
        return out
    }

    /// An attribute value as text, as `AX.string` gives it: non-empty strings, URLs and numbers.
    public static func text(_ value: Any?) -> String? {
        if let text = value as? String, text.isEmpty { return nil }
        return valueText(value)
    }

    /// An empty AXValue confirms a cleared field. An unavailable attribute cannot confirm it.
    public static func valueText(_ value: Any?) -> String? {
        if let text = value as? String { return text }
        if let url = value as? URL { return url.absoluteString }
        if let number = value as? NSNumber { return number.stringValue }
        return nil
    }

    public static func rect(position: Any?, size: Any?) -> CGRect? {
        guard let position, let size, CFGetTypeID(position as AnyObject) == AXValueGetTypeID(), CFGetTypeID(size as AnyObject) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero, extent = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin), AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    public static func attribute<T>(_ element: AXUIElement, _ name: String) -> T? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success, let value else { return nil }
        return value as? T
    }

    public static func actionNames(_ element: AXUIElement) -> [String] {
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success else { return [] }
        return (names as? [String]) ?? []
    }

    public static func valueSettable(_ element: AXUIElement) -> Bool { isSettable(element, kAXValueAttribute) }

    public static func frame(of element: AXUIElement) -> CGRect? {
        frame(of: element, read: read)
    }

    public static func frame(of element: AXUIElement, read: (AXUIElement, [String]) -> [String: Any]) -> CGRect? {
        let values = read(element, [kAXPositionAttribute, kAXSizeAttribute])
        return rect(position: values[kAXPositionAttribute], size: values[kAXSizeAttribute])
    }

    /// A window's bounds from CGWindowList, only when it belongs to `pid` (on screen or not).
    public static func windowBounds(_ id: CGWindowID, pid: pid_t) -> CGRect? {
        guard let entry = (CGWindowListCopyWindowInfo([.optionIncludingWindow], id) as? [[String: Any]])?.first,
              (entry[kCGWindowOwnerPID as String] as? Int32) == pid,
              (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value == id,
              let raw = entry[kCGWindowBounds as String] as? NSDictionary else { return nil }
        return CGRect(dictionaryRepresentation: raw as CFDictionary)
    }
}
