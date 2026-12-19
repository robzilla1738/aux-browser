import Foundation

/// Normalizes and matches hostnames for Trusted Sites (agent confirmation bypasses).
public enum TrustedHost {
    /// Extracts a lowercase hostname without a leading `www.`, port, path, query, or fragment.
    /// Accepts either full `http`/`https` URLs or bare hosts (including `host:port`, `host/path`, and IPv6 literals).
    public static func normalize(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains(where: \.isWhitespace) else { return nil }

        if OmniboxInput.isIPv6(trimmed) {
            return trimmed.lowercased()
        }

        let components: URLComponents
        if trimmed.contains("://") {
            guard let parsed = URLComponents(string: trimmed),
                  let scheme = parsed.scheme?.lowercased(),
                  scheme == "http" || scheme == "https"
            else { return nil }
            components = parsed
        } else {
            let authorityEnd = trimmed.firstIndex { $0 == "/" || $0 == "?" || $0 == "#" } ?? trimmed.endIndex
            let authority = trimmed[..<authorityEnd]
            if !authority.hasPrefix("["), let colon = authority.firstIndex(of: ":") {
                let port = authority[authority.index(after: colon)...]
                guard !port.isEmpty, let number = UInt16(port), number > 0 else { return nil }
            }
            guard let parsed = URLComponents(string: "https://\(trimmed)") else { return nil }
            components = parsed
        }

        guard var host = components.host?.lowercased(), !host.isEmpty else { return nil }
        if host.hasPrefix("["), host.hasSuffix("]") {
            host = String(host.dropFirst().dropLast())
            return OmniboxInput.isIPv6(host) ? host : nil
        }
        if host.hasPrefix("www.") { host.removeFirst(4) }
        while host.hasSuffix(".") { host.removeLast() }
        guard !host.isEmpty, !host.hasPrefix("."), !host.contains("..") else { return nil }
        return host
    }

    /// True when `host` matches any entry in `trusted` — exact host, `www.`-stripped host, or any subdomain of a
    /// trusted domain (e.g. `shop.example.com` matches `example.com`, while `evil-example.com` does not).
    public static func matches(host: String, trusted: Set<String>) -> Bool {
        guard let candidate = normalize(host) else { return false }
        for entry in trusted {
            guard let allowed = normalize(entry) else { continue }
            if candidate == allowed { return true }
            if !isIPLiteral(allowed), candidate.hasSuffix(".\(allowed)") { return true }
        }
        return false
    }

    private static func isIPLiteral(_ host: String) -> Bool {
        OmniboxInput.isIPv4(host) || OmniboxInput.isIPv6(host)
    }
}
