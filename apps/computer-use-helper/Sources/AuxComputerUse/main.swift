import AppKit

// Entry dispatch: refuse to start unless the daemon started this process, disclaim TCC responsibility, then the
// actuation role for exactly `--actuator`, observer mode when there is no command (argv[1] missing or another
// flag), otherwise one one-shot command.
signal(SIGPIPE, SIG_IGN)
if let refused = OwnerStart.refused {
    Output.writeAll(Data(refused.utf8), to: STDERR_FILENO)
    exit(77)
}
Responsibility.reexecDisclaimedIfNeeded()

let arguments = CommandLine.arguments
if arguments.count == 2 && arguments[1] == "--actuator" {
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), Actuator.answerWait)
    let app = NSApplication.shared
    let delegate = ActuatorAppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
} else if arguments.count < 2 || arguments[1].hasPrefix("-") {
    let app = NSApplication.shared
    let delegate = ObserverAppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
} else {
    exit(OneShot.run(Array(arguments.dropFirst())))
}
