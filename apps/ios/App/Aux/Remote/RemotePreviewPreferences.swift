import Foundation

/// A choice to follow a named service belongs to this Aux account, Mac and Project.
@MainActor
@Observable
final class RemotePreviewPreferences {
    struct Key: Codable, Hashable {
        let account: String
        let host: String
        let project: String
        let service: String
    }

    private let defaults: UserDefaults
    private static let setting = "remote.previewFollows"
    private static let alertSetting = "remote.previewAlerts"
    private var alerts: [Key: UUID]
    private var lastReady: [Key: Date]

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        alerts = defaults.data(forKey: Self.alertSetting).flatMap { try? JSONDecoder().decode([Key: UUID].self, from: $0) } ?? [:]
        lastReady = defaults.data(forKey: Self.setting).flatMap { try? JSONDecoder().decode([Key: Date].self, from: $0) } ?? [:]
    }

    func follows(_ key: Key) -> Bool { lastReady[key] != nil }

    func setFollow(_ follow: Bool, key: Key, ready: Date?) {
        lastReady[key] = follow ? ready ?? .distantPast : nil
        save()
    }

    func alert(_ key: Key) -> UUID? { alerts[key] }

    func keyForAlert(_ id: UUID, account: String) -> Key? {
        alerts.first { $0.key.account == account && $0.value == id }?.key
    }

    func setAlert(_ id: UUID?, for key: Key) {
        alerts[key] = id
        defaults.set(try? JSONEncoder().encode(alerts), forKey: Self.alertSetting)
    }

    func clearAlerts(account: String, host: String? = nil) {
        alerts = alerts.filter { $0.key.account != account || (host != nil && $0.key.host != host) }
        defaults.set(try? JSONEncoder().encode(alerts), forKey: Self.alertSetting)
    }

    /// Saves the ready time before opening the browser. Reconnect and overlapping refreshes can't open it twice.
    func take(_ ready: Date, key: Key) -> Bool {
        guard let prior = lastReady[key], ready > prior else { return false }
        lastReady[key] = ready
        save()
        return true
    }

    private func save() {
        defaults.set(try? JSONEncoder().encode(lastReady), forKey: Self.setting)
    }
}
