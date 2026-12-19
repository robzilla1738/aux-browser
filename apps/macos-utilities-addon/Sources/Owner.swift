import Foundation

// C entry points for addon.c. One owner per Node Environment.

private final class Owner {
    let commands = Commands(system: MacSystem())
}

@_cdecl("aux_mu_create")
func auxCreate() -> UnsafeMutableRawPointer {
    Unmanaged.passRetained(Owner()).toOpaque()
}

/// Returns malloc'd JSON text; the caller frees it.
@_cdecl("aux_mu_run")
func auxRun(_ owner: UnsafeMutableRawPointer, _ command: UnsafePointer<CChar>, _ input: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    let owner = Unmanaged<Owner>.fromOpaque(owner).takeUnretainedValue()
    return strdup(owner.commands.run(String(cString: command), String(cString: input)))
}

/// Renders one Finder-style file icon directly to a malloc'd base64 PNG string; caller frees it.
@_cdecl("aux_mu_file_icon_base64")
func auxFileIconBase64(_ owner: UnsafeMutableRawPointer, _ path: UnsafePointer<CChar>, _ pixels: Int32) -> UnsafeMutablePointer<CChar>? {
    let system = Unmanaged<Owner>.fromOpaque(owner).takeUnretainedValue().commands.system
    guard system.custody.begin() else { return nil }
    defer { system.custody.end() }
    guard let png = system.fileIconPNG(forPath: String(cString: path), pixels: Int(pixels)), system.custody.isOpen else {
        return nil
    }
    return strdup(png.base64EncodedString())
}

/// Closes admission for good; true when no command or OS request is still in flight.
@_cdecl("aux_mu_close")
func auxClose(_ owner: UnsafeMutableRawPointer) -> Bool {
    Unmanaged<Owner>.fromOpaque(owner).takeUnretainedValue().commands.system.custody.closeAndDrain()
}

/// Drops the owner. Only called once it has drained.
@_cdecl("aux_mu_release")
func auxRelease(_ owner: UnsafeMutableRawPointer) {
    Unmanaged<Owner>.fromOpaque(owner).release()
}
