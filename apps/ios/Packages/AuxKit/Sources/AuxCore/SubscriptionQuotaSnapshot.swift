import Foundation

/// WidgetKit kind identifier for Aux's Home Screen Subscription Quota Widget.
public enum SubscriptionQuotaWidgetKind {
    public static let id = "\(AuxIdentity.namespace).ios.widgets.quota"
}

/// Cached subscription quota windows synced from the user's paired Mac for the Home Screen widget.
public struct SubscriptionQuotaSnapshot: Codable, Sendable, Equatable {
    public struct Window: Codable, Sendable, Equatable, Identifiable {
        public var id: String
        public var label: String
        public var usedPercent: Double
        public var resetsAt: Date?

        public init(id: String, label: String, usedPercent: Double, resetsAt: Date? = nil) {
            self.id = id
            self.label = label
            self.usedPercent = max(0, min(100, usedPercent))
            self.resetsAt = resetsAt
        }

        public var clampedUsedPercent: Double { max(0, min(100, usedPercent)) }
        public var usedFraction: Double { clampedUsedPercent / 100 }
        public var remainingPercent: Double { 100 - clampedUsedPercent }

        /// Compact window label suitable for glanceable small/medium Home Screen widgets.
        public var shortLabel: String {
            let lower = label.lowercased()
            if lower.contains("5") || lower.contains("five") || lower == "session" { return "5h" }
            if lower.contains("week") || lower.contains("7-day") || lower.contains("7d") { return "Weekly" }
            return label
        }

        public func hasResetPassed(at now: Date) -> Bool {
            resetsAt.map { $0 <= now } ?? false
        }
    }

    public struct Provider: Codable, Sendable, Equatable, Identifiable {
        public var id: String
        public var displayName: String
        public var observedAt: Date
        public var windows: [Window]

        public init(id: String, displayName: String, observedAt: Date, windows: [Window]) {
            self.id = id
            self.displayName = displayName
            self.observedAt = observedAt
            self.windows = windows
        }

        /// Nearest upcoming reset date among this provider's windows.
        public func nextReset(after now: Date) -> Date? {
            windows.compactMap(\.resetsAt).filter { $0 > now }.min()
        }
    }

    /// Data older than 30 minutes without a Mac refresh is marked stale honestly.
    public static let staleInterval: TimeInterval = 30 * 60

    public var hostID: String
    public var hostName: String
    public var hostOnline: Bool
    public var updatedAt: Date
    public var providers: [Provider]

    public init(hostID: String, hostName: String, hostOnline: Bool, updatedAt: Date, providers: [Provider]) {
        self.hostID = hostID
        self.hostName = hostName
        self.hostOnline = hostOnline
        self.updatedAt = updatedAt
        self.providers = providers
    }

    public func isStale(at now: Date = .now) -> Bool {
        !hostOnline || now.timeIntervalSince(updatedAt) >= Self.staleInterval
    }

    public func statusSummary(at now: Date = .now) -> String {
        if !hostOnline {
            return "Mac offline · \(Self.relativeAge(from: updatedAt, to: now))"
        }
        if isStale(at: now) {
            return "Updated \(Self.relativeAge(from: updatedAt, to: now))"
        }
        return hostName
    }

    public func compactStatusBadge(at now: Date = .now) -> String {
        if !hostOnline { return "Offline" }
        if isStale(at: now) { return "Stale" }
        return "Live"
    }

    /// Next date at which WidgetKit should re-evaluate this snapshot (upcoming reset, staleness transition, or 15 min).
    public func nextTimelineRefreshDate(after now: Date = .now) -> Date {
        var candidates: [Date] = [now.addingTimeInterval(15 * 60)]
        let staleBoundary = updatedAt.addingTimeInterval(Self.staleInterval)
        if hostOnline && staleBoundary > now {
            candidates.append(staleBoundary)
        }
        for provider in providers {
            for window in provider.windows {
                if let reset = window.resetsAt, reset > now {
                    candidates.append(reset)
                }
            }
        }
        return max(now.addingTimeInterval(60), candidates.min() ?? now.addingTimeInterval(15 * 60))
    }

    public static func resetCountdown(to date: Date, from now: Date = .now) -> String {
        let delta = date.timeIntervalSince(now)
        guard delta > 0 else { return "Reset passed" }
        let totalMinutes = Int(delta / 60)
        if totalMinutes < 1 { return "<1m" }
        if totalMinutes < 60 { return "\(totalMinutes)m" }
        let totalHours = totalMinutes / 60
        let remMinutes = totalMinutes % 60
        if totalHours < 24 {
            return remMinutes > 0 ? "\(totalHours)h \(remMinutes)m" : "\(totalHours)h"
        }
        let days = totalHours / 24
        let remHours = totalHours % 24
        return remHours > 0 ? "\(days)d \(remHours)h" : "\(days)d"
    }

    public static func relativeAge(from earlier: Date, to now: Date = .now) -> String {
        let delta = max(0, now.timeIntervalSince(earlier))
        let minutes = Int(delta / 60)
        if minutes < 1 { return "just now" }
        if minutes < 60 { return "\(minutes)m ago" }
        let hours = minutes / 60
        if hours < 24 { return "\(hours)h ago" }
        let days = hours / 24
        return "\(days)d ago"
    }

    /// Representative sample snapshot for WidgetKit previews, placeholders, and simulator QA.
    public static func sample(now: Date = .now, hostOnline: Bool = true) -> Self {
        let observed = hostOnline ? now.addingTimeInterval(-180) : now.addingTimeInterval(-2 * 3600 - 15 * 60)
        return SubscriptionQuotaSnapshot(
            hostID: "sample-mac",
            hostName: "Mac Studio",
            hostOnline: hostOnline,
            updatedAt: observed,
            providers: [
                Provider(
                    id: "claude-code",
                    displayName: "Claude",
                    observedAt: observed,
                    windows: [
                        Window(id: "5h", label: "Five-hour", usedPercent: 34, resetsAt: now.addingTimeInterval(2 * 3600 + 18 * 60)),
                        Window(id: "weekly", label: "Weekly", usedPercent: 46, resetsAt: now.addingTimeInterval(3 * 86400 + 6 * 3600)),
                    ]
                ),
                Provider(
                    id: "openai-codex",
                    displayName: "Codex",
                    observedAt: observed,
                    windows: [
                        Window(id: "fiveHour", label: "Five-hour", usedPercent: 78, resetsAt: now.addingTimeInterval(48 * 60)),
                        Window(id: "weekly", label: "Weekly", usedPercent: 37, resetsAt: now.addingTimeInterval(21 * 3600)),
                    ]
                ),
            ]
        )
    }
}

/// Atomic App Group cache shared between Aux and the AuxControls WidgetKit extension.
public struct SubscriptionQuotaCache: Sendable {
    public static let shared = SubscriptionQuotaCache(directory: Self.defaultDirectory)

    public static var defaultDirectory: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedInbox.suite)?
            .appending(path: "SubscriptionQuota", directoryHint: .isDirectory)
    }

    private let directory: URL?
    private static let fileName = "snapshot.json"

    public init(directory: URL?) {
        self.directory = directory
    }

    public func load() -> SubscriptionQuotaSnapshot? {
        guard let url = fileURL, let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(SubscriptionQuotaSnapshot.self, from: data)
    }

    public func save(_ snapshot: SubscriptionQuotaSnapshot) {
        guard let directory, let url = fileURL else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(snapshot) else { return }
        try? data.write(to: url, options: .atomic)
    }

    public func clear() {
        guard let url = fileURL else { return }
        try? FileManager.default.removeItem(at: url)
    }

    /// Merges one live provider update (e.g. from `cliStatus`) into the cached snapshot for `hostID`.
    @discardableResult
    public func merge(hostID: String, hostName: String, hostOnline: Bool,
                      provider: SubscriptionQuotaSnapshot.Provider, at now: Date = .now) -> SubscriptionQuotaSnapshot {
        guard !provider.windows.isEmpty else {
            return load() ?? SubscriptionQuotaSnapshot(hostID: hostID, hostName: hostName, hostOnline: hostOnline, updatedAt: now, providers: [])
        }
        var providers: [SubscriptionQuotaSnapshot.Provider] = []
        if let existing = load(), existing.hostID == hostID {
            providers = existing.providers.filter { $0.id != provider.id }
        }
        providers.append(provider)
        providers.sort { Self.providerRank($0) < Self.providerRank($1) }
        let updated = SubscriptionQuotaSnapshot(hostID: hostID, hostName: hostName, hostOnline: hostOnline, updatedAt: now, providers: providers)
        save(updated)
        return updated
    }

    /// Merges all windows from a Mac `models.usageReport` into the cache, preserving fresher live observations.
    @discardableResult
    public func mergeReport(hostID: String, hostName: String, hostOnline: Bool,
                            providers incoming: [SubscriptionQuotaSnapshot.Provider], at now: Date = .now) -> SubscriptionQuotaSnapshot {
        var byID: [String: SubscriptionQuotaSnapshot.Provider] = [:]
        if let existing = load(), existing.hostID == hostID {
            for provider in existing.providers { byID[provider.id] = provider }
        }
        for provider in incoming where !provider.windows.isEmpty {
            if let existing = byID[provider.id], existing.observedAt > provider.observedAt { continue }
            byID[provider.id] = provider
        }
        let merged = byID.values.sorted { Self.providerRank($0) < Self.providerRank($1) }
        let updated = SubscriptionQuotaSnapshot(hostID: hostID, hostName: hostName, hostOnline: hostOnline, updatedAt: now, providers: merged)
        save(updated)
        return updated
    }

    /// Updates online/offline status honestly without erasing the last observed quota windows.
    @discardableResult
    public func updateHostStatus(hostID: String, hostName: String, online: Bool) -> SubscriptionQuotaSnapshot? {
        guard var existing = load(), existing.hostID == hostID else { return nil }
        guard existing.hostOnline != online || existing.hostName != hostName else { return existing }
        existing.hostOnline = online
        existing.hostName = hostName
        save(existing)
        return existing
    }

    private var fileURL: URL? { directory?.appending(path: Self.fileName) }

    private static func providerRank(_ provider: SubscriptionQuotaSnapshot.Provider) -> (Int, String) {
        let id = provider.id.lowercased()
        if id.contains("claude") || id.contains("anthropic") { return (0, id) }
        if id.contains("codex") || id.contains("openai") { return (1, id) }
        return (2, id)
    }
}
