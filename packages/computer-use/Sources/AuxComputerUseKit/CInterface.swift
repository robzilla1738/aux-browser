import Foundation

// Stable bit assignments. Keep in sync with include/aux_computer_use.h.
private let actionBits: [UInt32: ControlAction] = [
    1: .press, 2: .confirm, 4: .increment, 8: .decrement, 16: .showMenu,
    32: .pick, 64: .cancel, 128: .open, 256: .replaceText,
    512: .focus, 1024: .select, 2048: .expand, 4096: .collapse,
    8192: .scrollUp, 16384: .scrollDown, 32768: .scrollLeft,
    65536: .scrollRight, 131072: .scrollToVisible,
]

private func checkStatus(_ call: () throws -> Void) -> Int32 {
    do {
        try call()
        return 0
    } catch let error as ComputerError {
        return error.rawValue
    } catch {
        return ComputerError.encodingFailed.rawValue
    }
}

private func exportJSON<T: Encodable>(
    to output: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?,
    _ load: () throws -> T
) -> Int32 {
    guard let output else { return ComputerError.invalidArgument.rawValue }
    output.pointee = nil
    return checkStatus {
        let data = try JSONEncoder().encode(load())
        let buffer = UnsafeMutablePointer<CChar>.allocate(capacity: data.count + 1)
        data.copyBytes(to: UnsafeMutableRawBufferPointer(start: buffer, count: data.count))
        buffer[data.count] = 0
        output.pointee = buffer
    }
}

// Session handles use OpaquePointer, the type Swift gives `auxcu_session *` when it imports
// include/aux_computer_use.h, so each definition matches the header's declaration exactly.
private func session(_ pointer: OpaquePointer?) -> ComputerSession? {
    guard let pointer else { return nil }
    return Unmanaged<ComputerSession>.fromOpaque(UnsafeRawPointer(pointer)).takeUnretainedValue()
}

@_cdecl("auxcu_v1_abi_version")
public func auxcuVersion() -> UInt32 { 1 }

@_cdecl("auxcu_v1_permissions")
public func auxcuPermissions() -> UInt32 {
    let status = PermissionStatus.current
    return (status.accessibility ? 1 : 0) | (status.screenRecording ? 2 : 0)
}

@_cdecl("auxcu_v1_windows")
public func auxcuWindows(_ output: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?) -> Int32 {
    exportJSON(to: output) { ComputerWindow.onScreen() }
}

@_cdecl("auxcu_v1_free")
public func auxcuFree(_ buffer: UnsafeMutablePointer<CChar>?) {
    buffer?.deallocate()
}

@_cdecl("auxcu_v1_create")
public func auxcuCreate(_ pid: Int32, _ windowID: UInt32, _ allowed: UInt32,
                        _ output: UnsafeMutablePointer<OpaquePointer?>?) -> Int32 {
    guard let output else { return ComputerError.invalidArgument.rawValue }
    output.pointee = nil
    return checkStatus {
        guard allowed & ~actionBits.keys.reduce(0, |) == 0 else { throw ComputerError.invalidArgument }
        let actions = Set(actionBits.compactMap { allowed & $0.key != 0 ? $0.value : nil })
        let target = try ComputerWindow(pid: pid, windowID: windowID)
        let created = try ComputerSession(window: target, allowedActions: actions)
        output.pointee = OpaquePointer(Unmanaged.passRetained(created).toOpaque())
    }
}

@_cdecl("auxcu_v1_snapshot")
public func auxcuSnapshot(_ pointer: OpaquePointer?, _ limit: UInt32,
                          _ output: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>?) -> Int32 {
    exportJSON(to: output) {
        guard let current = session(pointer) else { throw ComputerError.invalidArgument }
        return try current.snapshot(limit: Int(limit))
    }
}

@_cdecl("auxcu_v1_perform")
public func auxcuPerform(_ pointer: OpaquePointer?, _ token: UnsafePointer<CChar>?,
                         _ bit: UInt32, _ value: UnsafePointer<CChar>?) -> Int32 {
    checkStatus {
        guard let current = session(pointer), let action = actionBits[bit],
              let token, let string = String(validatingCString: token), let id = UUID(uuidString: string)
        else { throw ComputerError.invalidArgument }
        let text = value.flatMap { String(validatingCString: $0) }
        guard value == nil || text != nil else { throw ComputerError.invalidArgument }
        try current.perform(action, on: id, text: text)
    }
}

@_cdecl("auxcu_v1_cancel")
public func auxcuCancel(_ pointer: OpaquePointer?) {
    session(pointer)?.cancel()
}

@_cdecl("auxcu_v1_close")
public func auxcuClose(_ pointer: OpaquePointer?) {
    session(pointer)?.close()
}

@_cdecl("auxcu_v1_destroy")
public func auxcuDestroy(_ pointer: OpaquePointer?) {
    guard let pointer else { return }
    Unmanaged<ComputerSession>.fromOpaque(UnsafeRawPointer(pointer)).takeRetainedValue().close()
}
