import AuxCore
import Foundation

/// Short notes the agent keeps about sites it has worked on (a search URL, the direct path to
/// something, a popup to close), handed back the next time it opens that site.
@MainActor
enum SiteTips {
    private static let key = "aux.siteTips.v1"
    private static let perSite = 6
    private static let length = 220

    static func tips(for host: String) -> [String] {
        all()[normalized(host)] ?? []
    }

    static func remember(_ tip: String, for host: String) {
        let tip = String(tip.trimmingCharacters(in: .whitespacesAndNewlines).prefix(length))
        let host = normalized(host)
        guard !tip.isEmpty, !host.isEmpty else { return }
        var stored = all()
        var list = (stored[host] ?? []).filter { $0.caseInsensitiveCompare(tip) != .orderedSame }
        list.append(tip)
        stored[host] = Array(list.suffix(perSite))
        UserDefaults.standard.set(try? JSONEncoder().encode(stored), forKey: key)
    }

    static func forgetAll() {
        UserDefaults.standard.removeObject(forKey: key)
    }

    private static func all() -> [String: [String]] {
        guard let data = UserDefaults.standard.data(forKey: key) else { return [:] }
        return (try? JSONDecoder().decode([String: [String]].self, from: data)) ?? [:]
    }

    private static func normalized(_ host: String) -> String {
        let lower = host.lowercased()
        return lower.hasPrefix("www.") ? String(lower.dropFirst(4)) : lower
    }
}
