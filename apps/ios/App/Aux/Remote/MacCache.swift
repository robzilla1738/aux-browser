import AuxRemote
import Foundation
import SQLite3

/// A Mac chat as opening it read it from the Mac, kept so the next open draws it before the Mac answers.
struct MacChatOpening: Codable, Sendable, Equatable {
    var record: RemoteSession
    var page: RemoteHistoryPage?
    /// The active turn's messages, or the whole transcript from a Mac without pages.
    var history: [RemoteMessage]
    var rows: [RemoteMessageRow]
    var rewind: RemoteRewindBoundary?
}

/// What the phone last saw of its Macs, on disk so Aux draws it the moment it opens: each Mac's chat list and catalog,
/// the chats opened lately, and the chat left open. The Mac stays the authority: what it sends replaces what's here.
/// The file has complete protection, as the previews' file before it had, and sits in Caches, so it's never backed up.
actor MacCache {
    struct Catalog: Codable, Sendable, Equatable {
        var projects: [RemoteProject]
        var models: [RemoteModel]
        var features: [String]
    }

    /// The chat on screen when Aux last left it, opened again on the next launch.
    struct OpenChat: Codable, Sendable, Equatable {
        let host: String
        let chat: String
    }

    /// Bumped when what's stored changes shape; a cache of another shape is dropped, not read.
    private static let schema: Int32 = 1
    /// Chats whose pages are kept, across every Mac; the least recently opened go first.
    static let keptChats = 300
    /// A chat bigger than this when stored is read from the Mac each time instead.
    static let largestChat = 8 << 20

    private enum Value {
        case text(String)
        case blob(Data)
        case real(Double)
    }

    private let file: URL
    private var db: OpaquePointer?
    private var savedLists: [String: [RemoteSession]] = [:]
    /// Scoped deletion tombstones for this process so late in-flight list/opening writes cannot resurrect a deleted chat.
    private var deletedChats: Set<String> = []
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    private static func chatKey(account: String, host: String, chat: String) -> String {
        "\(account)\n\(host)\n\(chat)"
    }

    init(file: URL = URL.cachesDirectory.appending(path: "Aux/MacCache.sqlite")) {
        self.file = file
    }

    isolated deinit { sqlite3_close_v2(db) }

    // MARK: Chat lists

    func listSavedAt(account: String, host: String) -> Date? {
        var saved: Date?
        _ = run("SELECT saved FROM lists WHERE account = ? AND host = ?", [.text(account), .text(host)]) {
            saved = Date(timeIntervalSince1970: sqlite3_column_double($0, 0))
        }
        return saved
    }

    func chats(account: String, host: String) -> [RemoteSession] {
        let key = "\(account)\n\(host)"
        if let kept = savedLists[key] { return kept }
        guard let rows: [RemoteSession] = read("SELECT rows FROM lists WHERE account = ? AND host = ?", [.text(account), .text(host)])
        else { return [] }
        savedLists[key] = rows
        return rows
    }

    /// Reads the Mac on screen's list ahead, while the app draws its first frame: launch then finds it decoded rather
    /// than reading it after its sign-in is checked. With no Mac picked, the list saved last stands in, as the one Mac
    /// launch shows; other Macs' lists, kept for the one list across Macs, wait until those Macs are reached.
    func prefetch(host: String?) {
        var last: (account: String, host: String)?
        let (sql, values): (String, [Value]) = host.map { ("SELECT account, host FROM lists WHERE host = ? ORDER BY saved DESC LIMIT 1", [.text($0)]) }
            ?? ("SELECT account, host FROM lists ORDER BY saved DESC LIMIT 1", [])
        _ = run(sql, values) { statement in
            guard let account = sqlite3_column_text(statement, 0), let host = sqlite3_column_text(statement, 1) else { return }
            last = (String(cString: account), String(cString: host))
        }
        if let last { _ = chats(account: last.account, host: last.host) }
    }

    /// One chat the phone knows on that Mac: as it was last opened, else as its list last showed it.
    func chat(_ id: String, account: String, host: String) -> RemoteSession? {
        if let opening: MacChatOpening = read("SELECT opening FROM chats WHERE account = ? AND host = ? AND chat = ?",
                                              [.text(account), .text(host), .text(id)]) {
            return opening.record
        }
        return chats(account: account, host: host).first { $0.id == id }
    }

    func saveChats(_ sessions: [RemoteSession], account: String, host: String) {
        let rows = sessions.compactMap { row -> RemoteSession? in
            guard !deletedChats.contains(Self.chatKey(account: account, host: host, chat: row.id)) else { return nil }
            if row.incognito || row.ephemeral {
                forget(chat: row.id, account: account, host: host)
                return nil
            }
            return Self.listRow(row)
        }
        let key = "\(account)\n\(host)"
        guard savedLists[key] != rows else { return }
        if write("INSERT OR REPLACE INTO lists (account, host, rows, saved) VALUES (?, ?, ?, ?)",
                 [.text(account), .text(host)], rows, .real(Date.now.timeIntervalSince1970)) {
            savedLists[key] = rows
        }
    }

    /// As `RemoteSession.CodingKeys` saves a row, so a saved list compares equal to one read back. An approval's full
    /// request and the chat's folder stay on the Mac.
    private static func listRow(_ session: RemoteSession) -> RemoteSession {
        var row = session.listRow
        row.previewText = row.previewText.map { RemotePlainText.preview($0, limit: 600) }
        row.suspension?.request = .null
        row.cwd = nil
        return row
    }

    // MARK: Opened chats

    func opening(of chat: String, account: String, host: String) -> MacChatOpening? {
        let key: [Value] = [.text(account), .text(host), .text(chat)]
        guard let opening: MacChatOpening = read("SELECT opening FROM chats WHERE account = ? AND host = ? AND chat = ?", key) else { return nil }
        _ = write("UPDATE chats SET used = ? WHERE account = ? AND host = ? AND chat = ?", [.real(Date.now.timeIntervalSince1970)] + key)
        return opening
    }

    func saveOpening(_ opening: MacChatOpening, account: String, host: String) {
        let key: [Value] = [.text(account), .text(host), .text(opening.record.id)]
        guard !deletedChats.contains(Self.chatKey(account: account, host: host, chat: opening.record.id)) else { return }
        if opening.record.incognito || opening.record.ephemeral {
            forget(chat: opening.record.id, account: account, host: host)
            return
        }
        guard let data = try? encoder.encode(opening), data.count <= Self.largestChat else {
            _ = write("DELETE FROM chats WHERE account = ? AND host = ? AND chat = ?", key)
            return
        }
        guard write("INSERT OR REPLACE INTO chats (account, host, chat, opening, used) VALUES (?, ?, ?, ?, ?)",
                    key + [.blob(data), .real(Date.now.timeIntervalSince1970)]) else { return }
        _ = write("""
            DELETE FROM chats WHERE (account, host, chat) IN
                (SELECT account, host, chat FROM chats ORDER BY used DESC LIMIT -1 OFFSET \(Self.keptChats))
            """)
    }

    /// A chat the Mac deleted, or one that became private. Scoped to `(account, host, chat)` so other chats stay cached.
    func forget(chat: String, account: String, host: String) {
        deletedChats.insert(Self.chatKey(account: account, host: host, chat: chat))
        _ = write("DELETE FROM chats WHERE account = ? AND host = ? AND chat = ?", [.text(account), .text(host), .text(chat)])
        _ = write("DELETE FROM open WHERE account = ? AND host = ? AND chat = ?", [.text(account), .text(host), .text(chat)])
        let existing = chats(account: account, host: host)
        if existing.contains(where: { $0.id == chat }) {
            let remaining = existing.filter { $0.id != chat }
            let listKey = "\(account)\n\(host)"
            if write("INSERT OR REPLACE INTO lists (account, host, rows, saved) VALUES (?, ?, ?, ?)",
                     [.text(account), .text(host)], remaining, .real(Date.now.timeIntervalSince1970)) {
                savedLists[listKey] = remaining
            }
        }
    }

    // MARK: Catalogs

    func catalog(account: String, host: String) -> Catalog? {
        read("SELECT catalog FROM catalogs WHERE account = ? AND host = ?", [.text(account), .text(host)])
    }

    func saveCatalog(_ catalog: Catalog, account: String, host: String) {
        _ = write("INSERT OR REPLACE INTO catalogs (account, host, catalog, saved) VALUES (?, ?, ?, ?)",
                  [.text(account), .text(host)], catalog, .real(Date.now.timeIntervalSince1970))
    }

    // MARK: The chat left open

    func openChat(account: String) -> OpenChat? {
        var found: OpenChat?
        _ = run("SELECT host, chat FROM open WHERE account = ?", [.text(account)]) { statement in
            guard let host = sqlite3_column_text(statement, 0), let chat = sqlite3_column_text(statement, 1) else { return }
            found = OpenChat(host: String(cString: host), chat: String(cString: chat))
        }
        return found
    }

    func setOpenChat(_ chat: OpenChat?, account: String) {
        if let chat {
            guard !deletedChats.contains(Self.chatKey(account: account, host: chat.host, chat: chat.chat)) else { return }
            _ = write("INSERT OR REPLACE INTO open (account, host, chat) VALUES (?, ?, ?)", [.text(account), .text(chat.host), .text(chat.chat)])
        } else {
            _ = write("DELETE FROM open WHERE account = ?", [.text(account)])
        }
    }

    // MARK: Forgetting

    /// Everything kept for an account, as when it signs out.
    func clear(account: String) {
        savedLists = savedLists.filter { !$0.key.hasPrefix("\(account)\n") }
        deletedChats = deletedChats.filter { !$0.hasPrefix("\(account)\n") }
        for table in ["lists", "chats", "catalogs", "open"] {
            _ = write("DELETE FROM \(table) WHERE account = ?", [.text(account)])
        }
    }

    /// One Mac's chats and catalog, as when this device forgets that Mac or must pair with it again.
    func clear(host: String) {
        savedLists = savedLists.filter { !$0.key.hasSuffix("\n\(host)") }
        deletedChats = deletedChats.filter { !$0.contains("\n\(host)\n") }
        for table in ["lists", "chats", "catalogs", "open"] {
            _ = write("DELETE FROM \(table) WHERE host = ?", [.text(host)])
        }
    }

    // MARK: SQLite

    private func read<T: Decodable>(_ sql: String, _ values: [Value]) -> T? {
        var data: Data?
        _ = run(sql, values) { statement in
            guard let bytes = sqlite3_column_blob(statement, 0) else { return }
            data = Data(bytes: bytes, count: Int(sqlite3_column_bytes(statement, 0)))
        }
        // A row this build can't read is one an older build wrote; the Mac's answer replaces it.
        return data.flatMap { try? decoder.decode(T.self, from: $0) }
    }

    private func write(_ sql: String, _ values: [Value] = []) -> Bool {
        run(sql, values, row: nil)
    }

    private func write<T: Encodable>(_ sql: String, _ values: [Value], _ encoded: T, _ rest: Value) -> Bool {
        guard let data = try? encoder.encode(encoded) else { return false }
        return write(sql, values + [.blob(data), rest])
    }

    /// Runs one statement. A failure closes the database, so the next call opens it again: with complete protection it
    /// can't be read while the phone is locked, and reads again once it's unlocked.
    private func run(_ sql: String, _ values: [Value], row: ((OpaquePointer) -> Void)?) -> Bool {
        guard let db = open() else { return false }
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        var statement: OpaquePointer?
        defer { sqlite3_finalize(statement) }
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else { return fail() }
        for (index, value) in values.enumerated() {
            let position = Int32(index + 1)
            switch value {
            case .text(let text): sqlite3_bind_text(statement, position, text, -1, transient)
            case .blob(let data): _ = data.withUnsafeBytes { sqlite3_bind_blob(statement, position, $0.baseAddress, Int32($0.count), transient) }
            case .real(let number): sqlite3_bind_double(statement, position, number)
            }
        }
        while true {
            switch sqlite3_step(statement) {
            case SQLITE_ROW: row?(statement)
            case SQLITE_DONE: return true
            default: return fail()
            }
        }
    }

    private func fail() -> Bool {
        sqlite3_close_v2(db)
        db = nil
        return false
    }

    private func open() -> OpaquePointer? {
        if let db { return db }
        let folder = file.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        // The JSON file of list previews this replaces.
        try? FileManager.default.removeItem(at: folder.appending(path: "MacChatPreviews.json"))
        var opened: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX | SQLITE_OPEN_FILEPROTECTION_COMPLETE
        guard sqlite3_open_v2(file.path, &opened, flags, nil) == SQLITE_OK, let opened else {
            sqlite3_close_v2(opened)
            return nil
        }
        db = opened
        var version: Int32 = 0
        _ = run("PRAGMA user_version", []) { version = sqlite3_column_int($0, 0) }
        let ready = version == Self.schema || migrate(from: version)
        guard ready, run("PRAGMA journal_mode = WAL", [], row: { _ in }), write("PRAGMA synchronous = NORMAL") else {
            _ = fail()
            return nil
        }
        return db
    }

    private func migrate(from version: Int32) -> Bool {
        let tables = ["lists", "chats", "catalogs", "open"]
        let statements = (version == 0 ? [] : tables.map { "DROP TABLE IF EXISTS \($0)" }) + [
            "CREATE TABLE lists (account TEXT NOT NULL, host TEXT NOT NULL, rows BLOB NOT NULL, saved REAL NOT NULL, PRIMARY KEY (account, host)) WITHOUT ROWID",
            "CREATE TABLE chats (account TEXT NOT NULL, host TEXT NOT NULL, chat TEXT NOT NULL, opening BLOB NOT NULL, used REAL NOT NULL, PRIMARY KEY (account, host, chat)) WITHOUT ROWID",
            "CREATE INDEX chats_used ON chats (used)",
            "CREATE TABLE catalogs (account TEXT NOT NULL, host TEXT NOT NULL, catalog BLOB NOT NULL, saved REAL NOT NULL, PRIMARY KEY (account, host)) WITHOUT ROWID",
            "CREATE TABLE open (account TEXT NOT NULL PRIMARY KEY, host TEXT NOT NULL, chat TEXT NOT NULL) WITHOUT ROWID",
            "PRAGMA user_version = \(Self.schema)",
        ]
        return statements.allSatisfy { write($0) }
    }
}
