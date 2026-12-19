import AppKit
import ApplicationServices
import Carbon
import Contacts
import CoreGraphics
import IOKit
import ScreenCaptureKit

/// The two permissions the observer uses. Input Monitoring is deliberately absent:
/// the observer reads no keyboard or pointer input, so it never asks for it.
enum Permission: String, CaseIterable {
    case accessibility, screenRecording

    var title: String {
        switch self {
        // macOS 27 renamed the Privacy & Security pane.
        case .accessibility:
            if #available(macOS 27, *) { "Device Control and Data Access" } else { "Accessibility" }
        case .screenRecording: "Screen Recording"
        }
    }

    var detail: String {
        switch self {
        case .accessibility: "Reads on-screen app content"
        case .screenRecording: "Reads text from image-only windows"
        }
    }

    var symbol: String {
        switch self {
        case .accessibility: "accessibility"
        case .screenRecording: "rectangle.dashed.badge.record"
        }
    }

    var settingsURL: URL {
        let anchor = switch self {
        case .accessibility: "Privacy_Accessibility"
        case .screenRecording: "Privacy_ScreenCapture"
        }
        return URL(string: "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?\(anchor)")!
    }

    /// The switch in this permission's Settings list that stands for the helper. Accessibility is the helper's
    /// own ("Aux Computer Use"). Screen Recording is the app's the helper is found in: asked by a helper inside
    /// Aux.app, macOS names "Aux" in its prompt, lists "Aux", and answers the helper's captures by that switch
    /// (macOS 15.7, candidate 642). The helper's own row there, dragged in, opens nothing.
    var listName: String { self == .screenRecording ? Self.hostName : SettingsGuide.name }

    /// Whether the helper itself can be put in the list (dragged from the guide): the list's + button
    /// can't reach a helper nested in Aux.app. macOS adds the Screen Recording switch itself when asked.
    var takesHelper: Bool { self == .accessibility }

    static let hostName: String = {
        let host = hostApp(of: Bundle.main.bundleURL), info = Bundle(url: host)?.infoDictionary
        return info?["CFBundleDisplayName"] as? String ?? info?["CFBundleName"] as? String ?? host.deletingPathExtension().lastPathComponent
    }()

    /// The outermost app a bundle is in; the bundle itself when it is in none.
    static func hostApp(of bundle: URL) -> URL {
        var url = URL(fileURLWithPath: "/")
        for part in bundle.standardizedFileURL.pathComponents.dropFirst() {
            url.appendPathComponent(part)
            if part.hasSuffix(".app") { return url }
        }
        return bundle
    }

    /// Dropped into its Settings list during this run, where macOS has yet to show this run the grant, so
    /// nothing asks again meanwhile. Main thread only.
    static var addedThisRun: Set<Permission> = []
    /// Allowed, or in its list and waiting for macOS to show the grant to this run.
    var settled: Bool { Self.settled(granted: granted, added: Self.addedThisRun.contains(self)) }

    static func settled(granted: Bool, added: Bool) -> Bool { granted || added }

    /// Never prompts.
    var granted: Bool {
        switch self {
        case .accessibility: AXIsProcessTrusted()
        case .screenRecording: ScreenAccess.allowed
        }
    }

    /// Screen Recording has macOS add its switch to the list and ask; Accessibility is added by the
    /// user through the guide.
    func request() {
        if self == .screenRecording { ScreenAccess.request() }
    }
}

/// Whether this process can capture a window now.
///
/// `CGPreflightScreenCaptureAccess` answers once for the life of a process: a helper that was running when
/// the person turned the switch on kept saying no, so onboarding stayed at Allow and nothing looked at a
/// window until Aux was started again (candidate 642). TCC's own record cannot stand in for it: asked by
/// the helper it answers for the helper's identity, and the switch is the app's (`Permission.listName`).
/// So once this run has asked, the answer is ScreenCaptureKit's own, the call every capture starts with:
/// tried at most once a second until it works. Before this run has asked, only the preflight is read,
/// since trying a capture is what makes macOS ask.
enum ScreenAccess {
    private static let lock = NSLock()
    private static var asked = false, captured = false, trying = false, triedAt = Date.distantPast

    /// Never prompts.
    static var allowed: Bool {
        if CGPreflightScreenCaptureAccess() { return true }
        lock.lock()
        let start = due(asked: asked, captured: captured, trying: trying, since: Date().timeIntervalSince(triedAt)), known = captured
        if start { trying = true }
        lock.unlock()
        if start { SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { content, _ in tried(content != nil) } }
        return known
    }

    /// Whether to try a capture now: this run asked, none has worked yet, none is under way, and a second has passed.
    static func due(asked: Bool, captured: Bool, trying: Bool, since: TimeInterval) -> Bool {
        asked && !captured && !trying && since >= 1
    }

    /// macOS's own prompt, which adds the switch to the list. Main thread.
    static func request() {
        lock.lock()
        asked = true
        lock.unlock()
        _ = CGRequestScreenCaptureAccess()
    }

    /// A capture was refused for want of the permission: the switch was turned off again.
    static func refused() { tried(false) }

    private static func tried(_ worked: Bool) {
        lock.lock()
        captured = worked
        trying = false
        triedAt = Date()
        lock.unlock()
    }
}

/// Structured diagnostic state for macOS Secure Event Input (`IsSecureEventInputEnabled()`).
/// Strictly diagnostic: Aux never blocks or refuses input based on global Secure Input; instead it
/// reports who holds it (via public IOKit `IOConsoleUsers` / `kCGSSessionSecureInputPID`) when active.
struct SecureInputDiagnostic: Equatable {
    let active: Bool
    let pid: pid_t?
    let app: String?
    let bundleId: String?

    static let inactive = SecureInputDiagnostic(active: false, pid: nil, app: nil, bundleId: nil)

    var jsonFields: JSON {
        guard active else { return [:] }
        var fields: JSON = ["secureInput": true]
        if let pid { fields["secureInputPid"] = Int(pid) }
        if let app, !app.isEmpty { fields["secureInputApp"] = app }
        if let bundleId, !bundleId.isEmpty { fields["secureInputBundleId"] = bundleId }
        return fields
    }
}

enum SecureInput {
    static func current(
        enabled: () -> Bool = { IsSecureEventInputEnabled() },
        consoleUsers: () -> [[String: Any]]? = liveConsoleUsers,
        appInfo: (pid_t) -> (name: String?, bundleId: String?) = liveAppInfo
    ) -> SecureInputDiagnostic {
        guard enabled() else { return .inactive }
        let pid = consoleUsers().flatMap(ownerPID(from:))
        let info = pid.map(appInfo)
        return SecureInputDiagnostic(active: true, pid: pid, app: info?.name, bundleId: info?.bundleId)
    }

    /// Extracts the owning process PID from IOKit's `IOConsoleUsers` array, preferring the active
    /// on-console session. Pure, so it is unit-tested.
    static func ownerPID(from consoleUsers: [[String: Any]]) -> pid_t? {
        let onConsole = consoleUsers.filter { ($0["kCGSSessionOnConsoleKey"] as? Bool) == true }
        let rest = consoleUsers.filter { ($0["kCGSSessionOnConsoleKey"] as? Bool) != true }
        for user in onConsole + rest {
            if let number = user["kCGSSessionSecureInputPID"] as? NSNumber,
               CFGetTypeID(number) != CFBooleanGetTypeID() {
                let pid = number.int32Value
                if pid > 0 { return pid }
            }
        }
        return nil
    }

    static func liveConsoleUsers() -> [[String: Any]]? {
        let root = IORegistryGetRootEntry(kIOMainPortDefault)
        guard root != 0 else { return nil }
        defer { IOObjectRelease(root) }
        guard let raw = IORegistryEntryCreateCFProperty(root, "IOConsoleUsers" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() else {
            return nil
        }
        return raw as? [[String: Any]]
    }

    static func liveAppInfo(pid: pid_t) -> (name: String?, bundleId: String?) {
        guard let app = NSRunningApplication(processIdentifier: pid) else { return (nil, nil) }
        return (app.localizedName, app.bundleIdentifier)
    }
}

enum Permissions {
    /// How the helper reports Input Monitoring wherever the protocol leaves room for it.
    static let inputMonitoring = "not-used"

    static var secureInput: Bool { IsSecureEventInputEnabled() }

    /// `permissions.check`: the daemon's `{automation, contacts, fullDiskAccess, responsibleSelf}` plus the
    /// observer's own permissions. Nothing prompts.
    static func check() -> JSON {
        ["automation": automationAllowed(), "contacts": CNContactStore.authorizationStatus(for: .contacts) == .authorized,
         "fullDiskAccess": fullDiskAccess(), "responsibleSelf": Responsibility.isSelf,
         "accessibility": Permission.accessibility.granted, "screenRecording": Permission.screenRecording.granted,
         "inputMonitoring": inputMonitoring]
    }

    private static func automationAllowed() -> Bool {
        var target = AEAddressDesc()
        let bundleId = "com.apple.MobileSMS"
        guard bundleId.withCString({ AECreateDesc(typeApplicationBundleID, $0, bundleId.utf8.count, &target) }) == noErr else { return false }
        defer { AEDisposeDesc(&target) }
        return AEDeterminePermissionToAutomateTarget(&target, typeWildCard, typeWildCard, false) == noErr
    }

    /// Whether the Messages database can be opened. It is opened and closed, never read.
    private static func fullDiskAccess() -> Bool {
        guard let home = getpwuid(getuid())?.pointee.pw_dir else { return false }
        let fd = open(String(cString: home) + "/Library/Messages/chat.db", O_RDONLY | O_NOFOLLOW)
        if fd >= 0 { close(fd) }
        return fd >= 0
    }
}
