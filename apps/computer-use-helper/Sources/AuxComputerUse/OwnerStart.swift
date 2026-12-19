import AuxOwnerStart

/// Verify that the daemon launched this process as its Computer Use helper.
/// The parent check in Sources/AuxOwnerStart/start.c also distinguishes the
/// helper from ordinary child processes launched by the daemon.
///
/// The test rig uses a separate identity. It refuses the production signature
/// and must stay out of distributed app bundles.
enum OwnerStart {
    static let refusal = "aux-computer-use: not started by Aux\n"
    #if AUX_RIG_START
    static let rigRefusal = "aux-computer-use: a rig build does not run as Aux Computer Use\n"
    static var refused: String? { AuxSignedAs("dev.aux.browser.daemon.computer-use") ? rigRefusal : nil }
    #else
    static var refused: String? { AuxOwnerStartedThisProcess() ? nil : refusal }
    #endif
}
