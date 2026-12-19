import ApplicationServices
import Carbon.HIToolbox
import Foundation

/// A process and window selected by the host. Enumeration excludes desktop
/// surfaces, overlays and windows outside the current on-screen list.
public struct ComputerWindow: Encodable, Sendable, Hashable {
    public let pid: pid_t
    public let windowID: CGWindowID

    public init(pid: pid_t, windowID: CGWindowID) throws {
        guard pid > 0, windowID != 0 else { throw ComputerError.invalidArgument }
        self.pid = pid
        self.windowID = windowID
    }

    public static func onScreen() -> [WindowInfo] {
        let entries = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
        ) as? [[String: Any]] ?? []
        return entries.compactMap { entry in
            guard entry[kCGWindowLayer as String] as? Int == 0,
                  let pid = entry[kCGWindowOwnerPID as String] as? pid_t,
                  let id = entry[kCGWindowNumber as String] as? CGWindowID,
                  let window = try? ComputerWindow(pid: pid, windowID: id),
                  let raw = entry[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: raw), !bounds.isEmpty else { return nil }
            return WindowInfo(window: window, application: entry[kCGWindowOwnerName as String] as? String,
                              title: entry[kCGWindowName as String] as? String, bounds: bounds)
        }
    }
}

public struct WindowInfo: Encodable, Sendable {
    public let window: ComputerWindow
    public let application: String?
    public let title: String?
    public let bounds: CGRect
}

public struct PermissionStatus: Sendable {
    public let accessibility: Bool
    public let screenRecording: Bool

    /// Checks the host's existing grants without requesting any new ones.
    public static var current: Self {
        Self(accessibility: AXIsProcessTrusted(), screenRecording: CGPreflightScreenCaptureAccess())
    }
}

struct AXWindow: WindowDriver {
    let target: ComputerWindow
    let element: AXUIElement

    init(_ target: ComputerWindow) throws {
        self.target = target
        self.element = try Self.resolve(target).element
    }

    private static func resolve(_ target: ComputerWindow) throws -> (element: AXUIElement, bounds: CGRect) {
        guard AXIsProcessTrusted() else { throw ComputerError.accessibilityRequired }
        let app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 1)
        guard let bounds = Accessibility.windowBounds(target.windowID, pid: target.pid),
              let windows: [AXUIElement] = Accessibility.attribute(app, kAXWindowsAttribute),
              let index = Accessibility.pick(windows.map { Accessibility.frame(of: $0) ?? .null }, bounds: bounds)
        else { throw ComputerError.staleWindow }
        return (windows[index], bounds)
    }

    func validate() throws -> CGRect {
        let current = try Self.resolve(target)
        guard CFEqual(element, current.element) else { throw ComputerError.staleWindow }
        return current.bounds
    }

    var root: any ControlNode { AXNode(window: self, element: element) }
}

private struct AXIdentity: Hashable {
    let element: AXUIElement
    static func == (left: Self, right: Self) -> Bool { CFEqual(left.element, right.element) }
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
}

private struct AXNode: ControlNode {
    let window: AXWindow
    let element: AXUIElement
    var identity: AnyHashable { AXIdentity(element: element) }

    private func verifyOwner() throws {
        var pid: pid_t = 0
        guard AXUIElementGetPid(element, &pid) == .success, pid == window.target.pid else {
            throw ComputerError.staleControl
        }
        if CFEqual(element, window.element) { return }
        guard let owner: AXUIElement = Accessibility.attribute(element, kAXWindowAttribute),
              CFEqual(owner, window.element) else { throw ComputerError.staleControl }
    }

    func read() throws -> Reading {
        try verifyOwner()
        let attributes = Accessibility.fingerprintAttributes + [kAXEnabledAttribute, kAXPositionAttribute, kAXSizeAttribute]
        let data = Accessibility.read(element, attributes)
        let fingerprint = Accessibility.Fingerprint(data)
        guard let role = fingerprint.role else { throw ComputerError.staleControl }
        let enabled = data[kAXEnabledAttribute] as? Bool ?? true
        let frame = Accessibility.rect(position: data[kAXPositionAttribute], size: data[kAXSizeAttribute])
        var value: String?
        var actions = [ControlAction]()
        if !fingerprint.isSecure {
            let raw: CFTypeRef? = Accessibility.attribute(element, kAXValueAttribute)
            value = Accessibility.valueText(raw)
            if enabled {
                actions = Accessibility.offered(element, role: role, subrole: fingerprint.subrole)
                    .compactMap(ControlAction.init(rawValue:))
            }
        }
        return Reading(fingerprint: fingerprint, enabled: enabled, frame: frame, value: value, actions: actions)
    }

    func children(limit: Int) -> (nodes: [any ControlNode], truncated: Bool) {
        var count: CFIndex = 0
        guard AXUIElementGetAttributeValueCount(element, kAXChildrenAttribute as CFString, &count) == .success,
              count > 0 else { return ([], false) }
        var result: CFArray?
        guard limit > 0,
              AXUIElementCopyAttributeValues(element, kAXChildrenAttribute as CFString, 0, min(count, limit), &result) == .success,
              let children = result as? [AXUIElement] else { return ([], true) }
        return (children.map { AXNode(window: window, element: $0) }, children.count < count)
    }

    func dispatch(_ action: ControlAction, text: String?, check: () throws -> Void) throws {
        try verifyOwner()
        guard !IsSecureEventInputEnabled() else { throw ComputerError.secureInput }
        try check()
        let result: AXError
        if action == .replaceText, let text {
            result = Accessibility.setValue(text, on: element)
        } else {
            result = Accessibility.dispatch(action.rawValue, on: element)
        }
        guard result == .success else { throw ComputerError.dispatchFailed }
    }
}
