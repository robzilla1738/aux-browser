import Foundation
import AuxComputerUseC
import Testing
@testable import AuxComputerUseKit

private final class Fixture: WindowDriver, ControlNode {
    var root: any ControlNode { self }
    var identity: AnyHashable { ObjectIdentifier(self) }
    var valid = true
    var role = "AXButton"
    var title = "Continue"
    var enabled = true
    var secure = false
    var actions = [ControlAction.press, .showMenu]
    var descendants = [Fixture]()
    var sent = [(ControlAction, String?)]()
    var failDispatch = false
    var onRead: (() -> Void)?
    var onDispatch: (() -> Void)?
    var reads = 0

    func session(_ allowed: Set<ControlAction> = [.press]) throws -> ComputerSession {
        try ComputerSession(window: ComputerWindow(pid: 42, windowID: 7), allowedActions: allowed, driver: self)
    }

    func validate() throws -> CGRect {
        guard valid else { throw ComputerError.staleWindow }
        return CGRect(x: 0, y: 0, width: 320, height: 240)
    }

    func read() throws -> Reading {
        reads += 1
        onRead?()
        let fingerprint = Accessibility.Fingerprint(
            role: role, subrole: secure ? "AXSecureTextField" : nil, title: title
        )
        return Reading(fingerprint: fingerprint, enabled: enabled, frame: nil, value: "sample", actions: actions)
    }

    func children(limit: Int) -> (nodes: [any ControlNode], truncated: Bool) {
        (Array(descendants.prefix(limit)), descendants.count > limit)
    }

    func dispatch(_ action: ControlAction, text: String?, check: () throws -> Void) throws {
        onDispatch?()
        try check()
        sent.append((action, text))
        if failDispatch { throw ComputerError.dispatchFailed }
    }
}

@Test func oneShotActions() throws {
    let window = Fixture()
    let session = try window.session()
    let first = try session.snapshot().controls[0]
    #expect(first.actions == [.press])
    #expect(throws: ComputerError.actionDenied) { try session.perform(.showMenu, on: first.id) }
    try session.perform(.press, on: first.id)
    #expect(throws: ComputerError.staleControl) { try session.perform(.press, on: first.id) }
    #expect(window.sent.map(\.0) == [.press])
}

@Test func readOnlyAndCrossSession() throws {
    let window = Fixture()
    let readOnly = try window.session([])
    let id = try readOnly.snapshot().controls[0].id
    #expect(throws: ComputerError.actionDenied) { try readOnly.perform(.press, on: id) }
    let other = try window.session()
    let second = try other.snapshot().controls[0].id
    #expect(throws: ComputerError.staleControl) { try other.perform(.press, on: id) }
    _ = try other.snapshot()
    #expect(throws: ComputerError.staleControl) { try other.perform(.press, on: second) }
    #expect(window.sent.isEmpty)
}

@Test func currentIdentityAndAvailability() throws {
    let window = Fixture()
    let session = try window.session()
    let id = try session.snapshot().controls[0].id
    window.title = "Changed"
    #expect(throws: ComputerError.staleControl) { try session.perform(.press, on: id) }
    window.title = "Continue"
    window.enabled = false
    #expect(throws: ComputerError.actionUnavailable) { try session.perform(.press, on: id) }
    window.enabled = true
    window.actions = []
    #expect(throws: ComputerError.actionUnavailable) { try session.perform(.press, on: id) }
    window.valid = false
    #expect(throws: ComputerError.staleWindow) { try session.perform(.press, on: id) }
    #expect(window.sent.isEmpty)
}

@Test func secureEditorExcludesDescendants() throws {
    let window = Fixture()
    let child = Fixture()
    let session = try window.session()
    let id = try session.snapshot().controls[0].id
    window.secure = true
    window.descendants = [child]
    #expect(throws: ComputerError.secureInput) { try session.perform(.press, on: id) }
    let snapshot = try session.snapshot()
    #expect(snapshot.controls.count == 1)
    let control = snapshot.controls[0]
    #expect(control.redacted && control.value == nil && control.label == nil)
    #expect(control.actions.isEmpty)
    #expect(child.reads == 0)
    let json = String(decoding: try JSONEncoder().encode(snapshot), as: UTF8.self)
    #expect(!json.contains("sample"))
    #expect(!json.contains(window.title))
}

@Test func cancellationAndCloseAreIsolated() throws {
    let window = Fixture()
    let first = try window.session()
    let second = try window.session()
    window.onRead = { first.cancel() }
    #expect(throws: ComputerError.cancelled) { _ = try first.snapshot() }
    window.onRead = nil
    _ = try first.snapshot()
    first.close()
    first.close()
    #expect(throws: ComputerError.closed) { _ = try first.snapshot() }
    let id = try second.snapshot().controls[0].id
    try second.perform(.press, on: id)
    #expect(window.sent.count == 1)
}

@Test func boundedWalkReportsPartialResults() throws {
    let window = Fixture()
    let child = Fixture()
    window.descendants = [child, Fixture(), child]
    let session = try window.session()
    #expect(throws: ComputerError.invalidArgument) { _ = try session.snapshot(limit: 0) }
    let small = try session.snapshot(limit: 2)
    #expect(small.truncated)
    #expect(small.controls.map(\.depth) == [0, 1])
    let large = try session.snapshot()
    #expect(!large.truncated)
    #expect(large.controls.map(\.depth) == [0, 1, 1])
}

@Test func textIsExplicitAndFailureConsumesToken() throws {
    let window = Fixture()
    window.role = "AXTextField"
    window.actions = [.replaceText]
    let session = try window.session([.replaceText])
    let id = try session.snapshot().controls[0].id
    #expect(throws: ComputerError.invalidArgument) { try session.perform(.replaceText, on: id) }
    try session.perform(.replaceText, on: id, text: "café")
    #expect(window.sent.first?.1 == "café")
    let next = try session.snapshot().controls[0].id
    window.failDispatch = true
    #expect(throws: ComputerError.dispatchFailed) { try session.perform(.replaceText, on: next, text: "") }
    #expect(throws: ComputerError.staleControl) { try session.perform(.replaceText, on: next, text: "") }
}

@Test func captureRequiresExplicitOptIn() async throws {
    let session = try Fixture().session()
    await #expect(throws: ComputerError.actionDenied) { _ = try await session.capture() }
}

@Test func cHandleCanInspectAndDispatchToTheSameSession() throws {
    let window = Fixture()
    let session = try window.session()
    let handle = Unmanaged.passRetained(session).toOpaque()
    defer { auxcuDestroy(handle) }
    var json: UnsafeMutablePointer<CChar>?
    #expect(auxcuSnapshot(handle, 10, &json) == 0)
    defer { auxcuFree(json) }
    let buffer = try #require(json)
    let encoded = Data(String(cString: buffer).utf8)
    let object = try #require(try JSONSerialization.jsonObject(with: encoded) as? [String: Any])
    let controls = try #require(object["controls"] as? [[String: Any]])
    let id = try #require(controls.first?["id"] as? String)
    #expect(auxcuPerform(handle, id, 3, nil) == ComputerError.invalidArgument.rawValue)
    #expect(auxcuPerform(handle, id, 1, nil) == 0)
    #expect(auxcuPerform(handle, id, 1, nil) == ComputerError.staleControl.rawValue)
    #expect(window.sent.count == 1)
}

@Test func eachActionHasItsOwnCBit() throws {
    let actions: [ControlAction] = [
        .press, .confirm, .increment, .decrement, .showMenu, .pick, .cancel, .open, .replaceText,
        .focus, .select, .expand, .collapse, .scrollUp, .scrollDown, .scrollLeft, .scrollRight, .scrollToVisible,
    ]
    #expect(Set(actions) == Set(ControlAction.allCases))
    let window = Fixture()
    window.actions = actions
    let session = try window.session(Set(actions))
    let handle = Unmanaged.passRetained(session).toOpaque()
    defer { auxcuDestroy(handle) }
    let bits = [
        AUXCU_PRESS, AUXCU_CONFIRM, AUXCU_INCREMENT, AUXCU_DECREMENT, AUXCU_SHOW_MENU,
        AUXCU_PICK, AUXCU_CANCEL, AUXCU_OPEN, AUXCU_REPLACE_TEXT, AUXCU_FOCUS, AUXCU_SELECT,
        AUXCU_EXPAND, AUXCU_COLLAPSE, AUXCU_SCROLL_UP, AUXCU_SCROLL_DOWN, AUXCU_SCROLL_LEFT,
        AUXCU_SCROLL_RIGHT, AUXCU_SCROLL_TO_VISIBLE,
    ]
    #expect(bits.count == actions.count)
    let pointer = OpaquePointer(handle)
    for (index, action) in actions.enumerated() {
        let id = try session.snapshot().controls[0].id.uuidString
        let bit = UInt32(bits[index])
        #expect(bit == 1 << index)
        let status = action == .replaceText ? auxcu_v1_perform(pointer, id, bit, "example")
                                            : auxcu_v1_perform(pointer, id, bit, nil)
        #expect(status == 0)
        #expect(window.sent.last?.0 == action)
    }
    var result: UnsafeMutableRawPointer?
    #expect(auxcuCreate(42, 7, 1 << 31, &result) == ComputerError.invalidArgument.rawValue)
    #expect(result == nil)
}

@Test func closeDuringReadStopsBeforeChildrenAndReleasesStorage() throws {
    var window: Fixture? = Fixture()
    let child = Fixture()
    window?.descendants = [child]
    let released = { [weak window] in window }
    let session = try #require(window).session()
    window?.onRead = { session.close() }
    #expect(throws: ComputerError.closed) { _ = try session.snapshot() }
    #expect(child.reads == 0)
    window = nil
    #expect(released() == nil)
    #expect(throws: ComputerError.closed) { _ = try session.snapshot() }
}

@Test func cancellationDuringFinalTargetCheckDoesNotDispatch() throws {
    let window = Fixture()
    let session = try window.session()
    let id = try session.snapshot().controls[0].id
    window.onDispatch = { session.cancel() }
    #expect(throws: ComputerError.cancelled) { try session.perform(.press, on: id) }
    #expect(window.sent.isEmpty)
    window.onDispatch = nil
    let replacement = try session.snapshot().controls[0].id
    try session.perform(.press, on: replacement)
    #expect(window.sent.count == 1)
}

@Test func importedHeaderPreservesOwnershipAndCloseSemantics() throws {
    let window = Fixture()
    let session = try window.session()
    let handle = OpaquePointer(Unmanaged.passRetained(session).toOpaque())
    defer { auxcu_v1_destroy(handle) }
    #expect(auxcu_v1_abi_version() == 1)
    var buffer: UnsafeMutablePointer<CChar>?
    #expect(auxcu_v1_snapshot(handle, 1, &buffer) == AUXCU_OK)
    let first = try #require(buffer)
    defer { auxcu_v1_free(first) }
    let original = String(cString: first)
    auxcu_v1_cancel(handle)
    auxcu_v1_close(handle)
    auxcu_v1_close(handle)
    #expect(auxcu_v1_snapshot(handle, 1, &buffer) == AUXCU_CLOSED)
    #expect(buffer == nil)
    #expect(String(cString: first) == original)
}

@Test func abiErrorNumbersRemainStable() {
    let errors: [ComputerError] = [
        .invalidArgument, .accessibilityRequired, .staleWindow, .staleControl, .actionDenied,
        .actionUnavailable, .secureInput, .dispatchFailed, .cancelled, .closed,
        .screenRecordingRequired, .captureFailed, .encodingFailed,
    ]
    let imported = [
        AUXCU_INVALID_ARGUMENT, AUXCU_ACCESSIBILITY_REQUIRED, AUXCU_STALE_WINDOW, AUXCU_STALE_CONTROL,
        AUXCU_ACTION_DENIED, AUXCU_ACTION_UNAVAILABLE, AUXCU_SECURE_INPUT, AUXCU_DISPATCH_FAILED,
        AUXCU_CANCELLED, AUXCU_CLOSED, AUXCU_SCREEN_RECORDING_REQUIRED, AUXCU_CAPTURE_FAILED,
        AUXCU_ENCODING_FAILED,
    ]
    #expect(AUXCU_OK == 0)
    #expect(errors.map(\.rawValue) == imported.map { Int32($0) })
    #expect(errors.map(\.rawValue) == Array(Int32(1)...13))
}
