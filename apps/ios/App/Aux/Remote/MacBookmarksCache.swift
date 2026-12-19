import AuxRemote
import Foundation

/// Persistent offline cache of each paired Mac's Space bookmarks.
/// Stored in Application Support (not Caches) with no expiry so synced Mac bookmarks remain available
/// when the Mac is asleep or the phone is offline.
actor MacBookmarksCache {
    struct Entry: Codable, Sendable, Equatable {
        let syncedAt: Date
        let snapshot: RemoteBookmarksSnapshot
    }

    private struct Record: Codable {
        var accounts: [String: [String: Entry]]
    }

    private let file: URL
    private var record: Record?

    init(file: URL = URL.applicationSupportDirectory.appending(path: "Aux/MacBookmarks.json")) {
        self.file = file
    }

    func load(account: String, host: String) -> Entry? {
        read()?.accounts[account]?[host]
    }

    func save(_ snapshot: RemoteBookmarksSnapshot, syncedAt: Date = .now, account: String, host: String) {
        var next = read() ?? Record(accounts: [:])
        var hosts = next.accounts[account] ?? [:]
        hosts[host] = Entry(syncedAt: syncedAt, snapshot: snapshot)
        next.accounts[account] = hosts
        write(next)
    }

    func clear(account: String) {
        guard var next = read(), next.accounts.removeValue(forKey: account) != nil else { return }
        write(next)
    }

    func clear(host: String) {
        guard var next = read() else { return }
        var changed = false
        for account in Array(next.accounts.keys) {
            if next.accounts[account]?.removeValue(forKey: host) != nil {
                changed = true
                if next.accounts[account]?.isEmpty == true {
                    next.accounts.removeValue(forKey: account)
                }
            }
        }
        guard changed else { return }
        write(next)
    }

    private func read() -> Record? {
        if record == nil, let data = try? Data(contentsOf: file) {
            record = try? JSONDecoder().decode(Record.self, from: data)
        }
        return record
    }

    private func write(_ next: Record) {
        record = next
        if next.accounts.isEmpty {
            try? FileManager.default.removeItem(at: file)
            return
        }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(next).write(to: file, options: [.atomic, .completeFileProtection])
        } catch {
            // Live synced bookmarks still work in memory when disk persistence is unavailable.
        }
    }
}
