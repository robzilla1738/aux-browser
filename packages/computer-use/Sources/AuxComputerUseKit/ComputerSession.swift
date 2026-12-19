import CoreGraphics
import Foundation

/// A single action the host can authorize for this session.
public enum ControlAction: String, CaseIterable, Codable, Sendable {
    case press, confirm, increment, decrement, showMenu, pick, cancel, open, replaceText
    case focus, select, expand, collapse, scrollUp, scrollDown, scrollLeft, scrollRight, scrollToVisible
}

/// Error codes also returned by the versioned C interface.
public enum ComputerError: Int32, Error, Sendable {
    case invalidArgument = 1
    case accessibilityRequired = 2
    case staleWindow = 3
    case staleControl = 4
    case actionDenied = 5
    case actionUnavailable = 6
    case secureInput = 7
    case dispatchFailed = 8
    case cancelled = 9
    case closed = 10
    case screenRecordingRequired = 11
    case captureFailed = 12
    case encodingFailed = 13
}

/// A control token belongs to the most recent snapshot of a single session.
/// Coordinates use screen points with a top-left origin.
public struct Control: Encodable, Sendable {
    public let id: UUID
    public let depth: Int
    public let role: String
    public let label: String?
    public let value: String?
    public let frame: CGRect?
    public let enabled: Bool
    public let redacted: Bool
    public let actions: [ControlAction]
}

public struct Snapshot: Encodable, Sendable {
    public let controls: [Control]
    public let truncated: Bool
}

struct Reading {
    let fingerprint: Accessibility.Fingerprint
    let enabled: Bool
    let frame: CGRect?
    let value: String?
    let actions: [ControlAction]

    func describe(depth: Int, allowed: Set<ControlAction>) -> Control {
        let secure = fingerprint.isSecure
        return Control(
            id: UUID(), depth: depth, role: fingerprint.role ?? "AXUnknown",
            label: secure ? nil : fingerprint.title ?? fingerprint.description,
            value: secure ? nil : value, frame: frame, enabled: enabled, redacted: secure,
            actions: secure || !enabled ? [] : actions.filter { allowed.contains($0) }
        )
    }
}

/// References are held only while their snapshot is current.
protocol ControlNode {
    var identity: AnyHashable { get }
    func read() throws -> Reading
    func children(limit: Int) -> (nodes: [any ControlNode], truncated: Bool)
    func dispatch(_ action: ControlAction, text: String?, check: () throws -> Void) throws
}

protocol WindowDriver {
    func validate() throws -> CGRect
    var root: any ControlNode { get }
}

/// One authorized window. Calls are synchronous except capture. Run AX calls on a
/// worker queue. Call cancel() from any thread to stop pending work cooperatively.
public final class ComputerSession: @unchecked Sendable {
    public let window: ComputerWindow
    public let allowedActions: Set<ControlAction>
    public let permitsCapture: Bool

    private struct Reference {
        let node: any ControlNode
        let fingerprint: Accessibility.Fingerprint
        let actions: [ControlAction]
    }

    // The worker serializes access to this storage. Each operation retains it
    // only while executing. Close can detach it immediately, even during an AX call.
    private final class Binding {
        let driver: any WindowDriver
        var references = [UUID: Reference]()

        init(_ driver: any WindowDriver) {
            self.driver = driver
        }
    }

    private let worker = NSLock()
    private let state = NSLock()
    private var generation: UInt64 = 0
    private var binding: Binding?

    public convenience init(
        window: ComputerWindow, allowedActions: Set<ControlAction> = [], permitsCapture: Bool = false
    ) throws {
        try self.init(window: window, allowedActions: allowedActions, permitsCapture: permitsCapture,
                      driver: AXWindow(window))
    }

    init(window: ComputerWindow, allowedActions: Set<ControlAction>, permitsCapture: Bool = false,
         driver: any WindowDriver) {
        self.window = window
        self.allowedActions = allowedActions
        self.permitsCapture = permitsCapture
        self.binding = Binding(driver)
    }

    /// Inspect the window and issue a new set of control IDs. Starting a walk
    /// invalidates the previous set, even if the walk is later cancelled.
    public func snapshot(limit: Int = 2_000) throws -> Snapshot {
        guard limit > 0 else { throw ComputerError.invalidArgument }
        let ticket = try begin()
        return try worker.withLock {
            let active = try binding(for: ticket)
            let target = active.driver
            active.references.removeAll()
            _ = try target.validate()
            var stack = [(target.root, 0)]
            var seen = Set<AnyHashable>()
            var controls = [Control]()
            var pending = [UUID: Reference]()
            var truncated = false
            while let (node, depth) = stack.popLast() {
                try check(ticket)
                guard seen.insert(node.identity).inserted else { continue }
                guard controls.count < limit else { truncated = true; break }
                let reading: Reading
                do {
                    reading = try node.read()
                } catch ComputerError.staleControl where depth > 0 {
                    // A descendant can disappear during a walk. Never act on it.
                    truncated = true
                    continue
                }
                try check(ticket)
                let control = reading.describe(depth: depth, allowed: allowedActions)
                controls.append(control)
                if !control.actions.isEmpty {
                    pending[control.id] = Reference(node: node, fingerprint: reading.fingerprint, actions: control.actions)
                }
                // Secure editors can expose value text again through child nodes.
                if control.redacted { continue }
                let room = limit - controls.count - stack.count
                let children = node.children(limit: room)
                truncated = truncated || children.truncated
                stack.append(contentsOf: children.nodes.reversed().map { ($0, depth + 1) })
            }
            try check(ticket)
            _ = try target.validate()
            try check(ticket)
            active.references = pending
            return Snapshot(controls: controls, truncated: truncated)
        }
    }

    /// Dispatch once. Inspect again to verify the application's response.
    /// Every dispatch attempt consumes the snapshot, including an AX failure.
    public func perform(_ action: ControlAction, on id: UUID, text: String? = nil) throws {
        guard (action == .replaceText) == (text != nil) else { throw ComputerError.invalidArgument }
        let ticket = try begin()
        try worker.withLock {
            let active = try binding(for: ticket)
            let target = active.driver
            guard allowedActions.contains(action) else { throw ComputerError.actionDenied }
            guard let ref = active.references[id] else { throw ComputerError.staleControl }
            guard ref.actions.contains(action) else { throw ComputerError.actionUnavailable }
            _ = try target.validate()
            try check(ticket)
            let current = try ref.node.read()
            try check(ticket)
            guard !current.fingerprint.isSecure else { throw ComputerError.secureInput }
            guard current.fingerprint == ref.fingerprint else { throw ComputerError.staleControl }
            guard current.enabled, current.actions.contains(action) else { throw ComputerError.actionUnavailable }
            active.references.removeAll()
            try ref.node.dispatch(action, text: text) { try check(ticket) }
        }
    }

    /// Cancel outstanding work. An action already submitted to macOS cannot be recalled.
    public func cancel() {
        state.withLock { generation &+= 1 }
    }

    /// Stop admitting work immediately. A pending system call can finish later.
    /// Repeated calls have no effect. Already dispatched actions cannot be recalled.
    public func close() {
        state.withLock { binding = nil }
    }

    func begin() throws -> UInt64 {
        try state.withLock {
            guard binding != nil else { throw ComputerError.closed }
            return generation
        }
    }

    private func check(_ ticket: UInt64) throws {
        guard try begin() == ticket else { throw ComputerError.cancelled }
    }

    private func binding(for ticket: UInt64) throws -> Binding {
        try state.withLock {
            guard let binding else { throw ComputerError.closed }
            guard generation == ticket else { throw ComputerError.cancelled }
            return binding
        }
    }

    func captureBounds(ticket: UInt64) throws -> CGRect {
        try worker.withLock {
            let active = try binding(for: ticket)
            let target = active.driver
            guard permitsCapture else { throw ComputerError.actionDenied }
            let bounds = try target.validate()
            try check(ticket)
            return bounds
        }
    }
}
