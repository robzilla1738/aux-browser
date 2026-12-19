import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// A loopback service belonging to one Mac chat, with the private HTTPS origin its Mac has shared over Tailscale.
public struct RemoteDevelopmentPreview: Sendable, Equatable, Identifiable {
    public let id: String
    public let title: String
    public let localURL: URL
    public let mobileURL: URL
    public let readyURL: URL?
    public let readyAt: Date?

    init?(json: JSONValue) {
        guard let id = json["id"]?.string, !id.isEmpty, id.count <= 128,
              let title = json["title"]?.string, !title.isEmpty,
              let local = json["localURL"]?.string.flatMap({ URLComponents(string: $0) }),
              let mobile = json["mobileURL"]?.string.flatMap({ URLComponents(string: $0) }),
              Self.isLoopback(local), Self.hasOriginOnly(local), Self.hasOriginOnly(mobile),
              mobile.scheme?.lowercased() == "https",
              let name = mobile.host?.lowercased(), name.hasSuffix(".ts.net"), name.split(separator: ".").count >= 4,
              let localURL = local.url, let mobileURL = mobile.url else { return nil }
        self.id = id
        self.title = String(title.prefix(128))
        self.localURL = localURL
        self.mobileURL = mobileURL
        if let ready = json["readyURL"]?.string.flatMap(URL.init(string:)), Self.sameLocalService(ready, localURL) {
            readyURL = ready
        } else {
            readyURL = nil
        }
        readyAt = json["readyAt"]?.date
    }

    #if DEBUG
    public static let demo = Self(json: [
        "id": "serve:443", "title": "Checkout Preview", "localURL": "http://localhost:5173",
        "mobileURL": "https://build.example.ts.net", "readyURL": "http://localhost:5173/checkout",
    ])
    #endif

    /// Only a link to this service's loopback origin can take this route, and every percent-encoded component stays intact.
    public func mobileDestination(for request: URL) -> URL? {
        guard Self.sameLocalService(request, localURL),
              let source = URLComponents(url: request, resolvingAgainstBaseURL: false),
              var destination = URLComponents(url: mobileURL, resolvingAgainstBaseURL: false) else { return nil }
        destination.percentEncodedPath = source.percentEncodedPath
        destination.percentEncodedQuery = source.percentEncodedQuery
        destination.percentEncodedFragment = source.percentEncodedFragment
        return destination.url
    }

    public static func isLoopbackLink(_ url: URL) -> Bool {
        guard let parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return false }
        return isLoopback(parts)
    }

    /// From a Mac chat, listen addresses such as localhost or 0.0.0.0 name a verified preview on
    /// that Mac. A network-routable address retains its original origin and goes to the browser.
    public static func macPreviewURL(_ url: URL) -> URL? {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let host = parts.host?.lowercased(), let scheme = parts.scheme?.lowercased(),
              ["http", "https"].contains(scheme), parts.user == nil, parts.password == nil,
              parts.port.map({ (1...65_535).contains($0) }) ?? true else { return nil }
        if isLoopback(parts) { return url }
        // `app.localhost` resolves to the Mac's loopback like `localhost` does.
        guard ["localhost.", "0.0.0.0", "::", "[::]"].contains(host) || host.hasSuffix(".localhost") else { return nil }
        parts.host = "localhost"
        return parts.url
    }

    static func sameLocalService(_ url: URL, _ service: URL) -> Bool {
        guard let requested = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let local = URLComponents(url: service, resolvingAgainstBaseURL: false), isLoopback(requested) else { return false }
        let scheme = local.scheme?.lowercased()
        guard requested.scheme?.lowercased() == scheme else { return false }
        let defaultPort = scheme == "https" ? 443 : 80
        return (requested.port ?? defaultPort) == (local.port ?? defaultPort)
    }

    static func hasOriginOnly(_ url: URLComponents) -> Bool {
        url.user == nil && url.password == nil && (url.port.map { (1...65_535).contains($0) } ?? true)
            && (url.percentEncodedPath.isEmpty || url.percentEncodedPath == "/") && url.query == nil && url.fragment == nil
    }

    /// A literal address on a private network (RFC 1918, link-local, CGNAT/Tailscale, loopback, unspecified,
    /// unique-local/link-local IPv6, IPv4-mapped IPv6) or a `.local`/`.internal` single-label name:
    /// never a public site a preview may hand off to.
    public static func isPrivateAddress(_ host: String) -> Bool {
        let name = host.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
        if name.hasSuffix(".local") || name.hasSuffix(".internal") || (!name.contains(".") && !name.contains(":")) { return true }
        if name.contains(":") {
            let literal = name.split(separator: "%", maxSplits: 1).first.map(String.init) ?? name
            var v6 = in6_addr()
            guard inet_pton(AF_INET6, literal, &v6) == 1 else { return false }
            return withUnsafeBytes(of: v6) { bytes in
                if bytes[0..<15].allSatisfy({ $0 == 0 }) && (bytes[15] == 0 || bytes[15] == 1) { return true }
                if bytes[0] & 0xfe == 0xfc || (bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80) { return true }
                if bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xff && bytes[11] == 0xff {
                    return isPrivateIPv4(bytes[12], bytes[13])
                }
                return false
            }
        }
        var v4 = in_addr()
        guard inet_pton(AF_INET, name, &v4) == 1 else { return false }
        return withUnsafeBytes(of: v4.s_addr) { isPrivateIPv4($0[0], $0[1]) }
    }

    private static func isPrivateIPv4(_ first: UInt8, _ second: UInt8) -> Bool {
        switch (first, second) {
        case (10, _), (127, _), (0, _), (169, 254), (192, 168): true
        case (172, 16...31), (100, 64...127): true
        default: false
        }
    }

    private static func isLoopback(_ url: URLComponents) -> Bool {
        guard let host = url.host?.lowercased(), let scheme = url.scheme?.lowercased(),
              url.user == nil, url.password == nil, ["http", "https"].contains(scheme) else { return false }
        return ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)
    }
}
