import AuxCore
import Foundation

/// What the Needs you and Working widgets show: the Mac chats waiting on you and those working, across every connected
/// Mac, as the app last saw them. The app writes it to the app group whenever those lists change.
struct MacChatsSnapshot: Codable, Equatable {
    struct Chat: Codable, Equatable, Identifiable {
        var host: String
        var hostName: String
        var id: String
        var title: String
        /// Where it stands, as the inbox says it: "Needs approval", "Needs answer", "Working".
        var status: String
        /// When it started waiting or working.
        var since: Date?
        var provider: String?

        var url: URL { AuxDeepLink.macChat(host: host, chat: id) ?? AuxDeepLink.make("mac") }
    }

    var needsYou: [Chat]
    var working: [Chat]
    /// More than one Mac is connected, so each chat names its Mac.
    var showsMac: Bool
    var updatedAt: Date

    static let needsYouKind = "\(AuxIdentity.namespace).ios.needs-you"
    static let workingKind = "\(AuxIdentity.namespace).ios.working"
    /// How many of each list the snapshot keeps; the largest widget shows three.
    static let limit = 4

    /// The same chats, whenever each was written.
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.needsYou == rhs.needsYou && lhs.working == rhs.working && lhs.showsMac == rhs.showsMac
    }
}

enum MacChatsStore {
    private static var url: URL? {
        FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: SharedInbox.suite)?
            .appending(path: "MacChats/snapshot.json")
    }

    static func load() -> MacChatsSnapshot? {
        guard let url, let data = try? Data(contentsOf: url) else { return nil }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try? decoder.decode(MacChatsSnapshot.self, from: data)
    }

    static func save(_ snapshot: MacChatsSnapshot) {
        guard let url else { return }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        guard let data = try? encoder.encode(snapshot) else { return }
        try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    /// Signed out: the widgets show nothing of the account that was.
    static func clear() {
        guard let url else { return }
        try? FileManager.default.removeItem(at: url)
    }
}

extension MacChatsSnapshot {
    /// The widgets' gallery and in-app previews.
    static func sample(now: Date = .now) -> Self {
        Self(needsYou: [
            Chat(host: "h1", hostName: "Studio", id: "s1", title: "Fix the flaky checkout test", status: "Needs approval",
                 since: now - 240, provider: "claude-code"),
            Chat(host: "h1", hostName: "Studio", id: "s2", title: "Which API version to target?", status: "Needs answer",
                 since: now - 900, provider: "codex"),
        ], working: [
            Chat(host: "h1", hostName: "Studio", id: "s3", title: "Migrate settings to the new store", status: "Working",
                 since: now - 380, provider: "claude-code"),
            Chat(host: "h2", hostName: "MacBook Pro", id: "s4", title: "Write release notes for 781", status: "Working",
                 since: now - 75, provider: "opencode"),
            Chat(host: "h1", hostName: "Studio", id: "s5", title: "Profile the sidebar scroll", status: "Working",
                 since: now - 1500, provider: "codex"),
        ], showsMac: true, updatedAt: now)
    }
}
