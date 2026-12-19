import ApplicationServices
import Foundation

extension Accessibility {
    /// Direct AX operations for adapters that already enforce their own target
    /// identity, secure-input and permission checks. Prefer ComputerSession in hosts.
    public static func dispatch(_ name: String, on element: AXUIElement) -> AXError {
        if let state = stateActions[name] {
            return AXUIElementSetAttributeValue(element, state.attribute as CFString, state.value as CFBoolean)
        }
        if scrollActions[name] != nil { return scroll(name, in: element) }
        guard let action = actions[name] else { return .actionUnsupported }
        return AXUIElementPerformAction(element, action as CFString)
    }

    public static func setValue(_ text: String, on element: AXUIElement, like current: CFTypeRef? = nil) -> AXError {
        guard let value = typed(text, like: current) else { return .illegalArgument }
        return AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value)
    }

    /// One page in a scroll area: its own page action, else its scroll bar moved by a page.
    private static func scroll(_ name: String, in area: AXUIElement) -> AXError {
        let scroll = scrollActions[name]!
        // Its own page action where the app takes it. A table's scroll area offers one and then refuses it
        // (AXError -25205 from an NSScrollView around an NSTableView), so its bar is moved instead.
        if actionNames(area).contains(scroll.page), AXUIElementPerformAction(area, scroll.page as CFString) == .success { return .success }
        guard let bar = scrollBar(area, vertical: scroll.vertical), let now = (attribute(bar, kAXValueAttribute) as NSNumber?)?.doubleValue else { return .actionUnsupported }
        let visible = frame(of: area).map { scroll.vertical ? $0.height : $0.width } ?? 0
        let contents: [AXUIElement] = attribute(area, kAXContentsAttribute) ?? []
        let content = contents.first.flatMap(frame(of:)).map { scroll.vertical ? $0.height : $0.width } ?? 0
        let step = content > visible ? pageFraction(visible: visible, content: content) : 0.25
        let next = min(1, max(0, now + (scroll.forward ? step : -step)))
        return AXUIElementSetAttributeValue(bar, kAXValueAttribute as CFString, NSNumber(value: next))
    }
}
