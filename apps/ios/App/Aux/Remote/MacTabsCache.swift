import AuxRemote
import Foundation

/// Persistent cache of each paired Mac's open tabs and Space order.
/// Stored in Application Support so reopening Mac Tabs or switching Macs paints immediately with no layout jump,
/// and previously synced tabs stay readable while the Mac is offline.
actor MacTabsCache {
    struct Entry: Codable, Sendable, Equatable {
        let syncedAt: Date
        let spaces: [RemoteMacSpace]
    }

    private struct Record: Codable {
        var accounts: [String: [String: Entry]]
    }

    private let file: URL
    private var record: Record?

    init(file: URL = URL.applicationSupportDirectory.appending(path: "Aux/MacTabs.json")) {
        self.file = file
    }

    func load(account: String, host: String) -> Entry? {
        read()?.accounts[account]?[host]
    }

    /// Existing per-account, per-host caches provide the ownership evidence missing from legacy saved tabs.
    /// A shared Space ID has no unique owner, even if only one of its Macs is online.
    func uniqueOwners() -> [String: MacSpaceOwner] {
        var owners: [String: Set<MacSpaceOwner>] = [:]
        for (account, hosts) in read()?.accounts ?? [:] {
            for (host, entry) in hosts {
                let owner = MacSpaceOwner(account: account, host: host)
                for space in MacSpaceInventory.directory(in: entry.spaces) {
                    owners[space.id, default: []].insert(owner)
                }
            }
        }
        return owners.compactMapValues { $0.count == 1 ? $0.first : nil }
    }

    func save(_ spaces: [RemoteMacSpace], syncedAt: Date = .now, account: String, host: String) {
        var next = read() ?? Record(accounts: [:])
        var hosts = next.accounts[account] ?? [:]
        hosts[host] = Entry(syncedAt: syncedAt, spaces: spaces)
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
            // Live tabs still work in memory when disk persistence is unavailable.
        }
    }
}
