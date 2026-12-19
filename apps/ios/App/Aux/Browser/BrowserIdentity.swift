import Foundation

enum BrowserIdentity {
    private static var version: String {
        let system = ProcessInfo.processInfo.operatingSystemVersion
        return "\(system.majorVersion).\(system.minorVersion)"
    }

    private static var app: String {
        "Aux/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "1.0")"
    }

    // WebKit builds the device and OS portion itself. Supply browser compatibility
    // tokens, not a bare embedded-view identity, while still identifying Aux.
    static var applicationName: String {
        "Version/\(version) Mobile/15E148 Safari/604.1 \(app)"
    }

    static var desktopUserAgent: String {
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/\(version) Safari/605.1.15 \(app)"
    }
}
