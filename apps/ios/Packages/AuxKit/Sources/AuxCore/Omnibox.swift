import Foundation

public enum SearchEngine: String, Codable, Sendable, CaseIterable, Identifiable {
    case google, duckDuckGo, bing, kagi, perplexity

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .google: "Google"
        case .duckDuckGo: "DuckDuckGo"
        case .bing: "Bing"
        case .kagi: "Kagi"
        case .perplexity: "Perplexity"
        }
    }

    public func searchURL(for query: String) -> URL {
        var components: URLComponents
        switch self {
        case .google: components = URLComponents(string: "https://www.google.com/search")!
        case .duckDuckGo: components = URLComponents(string: "https://duckduckgo.com/")!
        case .bing: components = URLComponents(string: "https://www.bing.com/search")!
        case .kagi: components = URLComponents(string: "https://kagi.com/search")!
        case .perplexity: components = URLComponents(string: "https://www.perplexity.ai/search")!
        }
        components.queryItems = [URLQueryItem(name: "q", value: query)]
        return components.url!
    }
}

public enum OmniboxInput {
    /// Turns what someone typed into a URL to load: a URL as typed, a bare host, or a search.
    public static func url(for raw: String, engine: SearchEngine) -> URL {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let direct = navigableURL(text) { return direct }
        return engine.searchURL(for: text)
    }

    public static func navigableURL(_ text: String, knownPages: @autoclosure () -> [URL] = []) -> URL? {
        guard !text.isEmpty, !text.contains(where: \.isWhitespace) else { return nil }
        let lower = text.lowercased()
        if lower.hasPrefix("http://") || lower.hasPrefix("https://") || lower.hasPrefix("about:") {
            return URL(string: text)
        }
        let authorityEnd = text.firstIndex { $0 == "/" || $0 == "?" || $0 == "#" } ?? text.endIndex
        let authority = text[..<authorityEnd]
        guard let (hostOnly, isBracketedIPv6) = parseAuthority(authority) else { return nil }
        let lowerHost = hostOnly.lowercased()
        let looksLikeHost = isBracketedIPv6
            || lowerHost == "localhost"
            || isDomain(lowerHost)
            || isIPv4(lowerHost)
        guard looksLikeHost, var address = URLComponents(string: "https://\(text)") else { return nil }
        // Keep the scheme of an exact page already known to Aux. Other paths and ports can serve different apps.
        let match = knownPages().first {
            guard let page = URLComponents(url: $0, resolvingAgainstBaseURL: false),
                  page.scheme == "http" || page.scheme == "https" else { return false }
            let path = page.percentEncodedPath.isEmpty ? "/" : page.percentEncodedPath
            let requestedPath = address.percentEncodedPath.isEmpty ? "/" : address.percentEncodedPath
            return page.host?.lowercased() == address.host?.lowercased() && page.port == address.port
                && path == requestedPath && page.percentEncodedQuery == address.percentEncodedQuery
        }
        address.scheme = match?.scheme ?? "https"
        return address.url
    }

    private static func parseAuthority(_ authority: Substring) -> (host: String, isIPv6: Bool)? {
        guard !authority.isEmpty else { return nil }
        if authority.hasPrefix("[") {
            guard let close = authority.firstIndex(of: "]") else { return nil }
            let inside = String(authority[authority.index(after: authority.startIndex)..<close])
            guard isIPv6(inside) else { return nil }
            let after = authority[authority.index(after: close)...]
            if !after.isEmpty {
                guard after.hasPrefix(":"), let port = UInt16(after.dropFirst()), port > 0 else { return nil }
            }
            return (inside, true)
        }
        let parts = authority.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
        if parts.count == 2 {
            guard !parts[1].isEmpty, let port = UInt16(parts[1]), port > 0 else { return nil }
        }
        return (String(parts[0]), false)
    }

    private static func isDomain(_ lowerHost: String) -> Bool {
        guard !lowerHost.hasPrefix("."), !lowerHost.hasSuffix("."), !lowerHost.contains("..") else { return false }
        let labels = lowerHost.split(separator: ".")
        guard labels.count >= 2, let tld = labels.last else { return false }
        if tld.hasPrefix("xn--") {
            let rest = tld.dropFirst(4)
            return rest.count >= 2
                && !rest.hasPrefix("-") && !rest.hasSuffix("-")
                && rest.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
        }
        return tld.count >= 2 && tld.allSatisfy(\.isLetter)
    }

    static func isIPv4(_ text: String) -> Bool {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        return parts.count == 4 && parts.allSatisfy { UInt8($0) != nil }
    }

    static func isIPv6(_ text: String) -> Bool {
        var address = in6_addr()
        return text.withCString { inet_pton(AF_INET6, $0, &address) == 1 }
    }

    /// "github.com" for "https://www.github.com/foo".
    public static func displayHost(_ url: URL?) -> String {
        guard let host = url?.host() else { return url?.absoluteString ?? "" }
        return host.lowercased().hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}
