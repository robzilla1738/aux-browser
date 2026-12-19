import Foundation

/// A session another coding tool on the Mac keeps, as the Mac's index lists it
/// (`nativeSessions.list`), so it can be continued in Aux.
public struct RemoteNativeSession: Sendable, Hashable, Identifiable {
    /// Where the session is right now.
    public enum State: String, Sendable {
        /// Only in its tool.
        case none
        /// Already continued in Aux: `chatID` names the chat.
        case inAux
        /// Its tool has it open.
        case openElsewhere
        /// Its tool is working in it.
        case running
    }

    /// `tool:nativeId`.
    public var key: String
    public var tool: String
    public var title: String
    public var folder: String
    public var branch: String?
    public var lastActive: Date
    public var turns: Int
    /// The Mac reports a usage total for some Aux chats. Missing usage is unknown.
    public var tokens: Int?
    public var model: String?
    public var state: State
    /// The tool holding it, when another one does.
    public var holder: String?
    public var chatID: String?

    public var id: String { tool == "aux" ? "aux:\(key)" : key }

    public init(key: String, tool: String, title: String, folder: String, branch: String? = nil, lastActive: Date, turns: Int,
                model: String? = nil, state: State = .none, holder: String? = nil, chatID: String? = nil) {
        self.key = key
        self.tool = tool
        self.title = title
        self.folder = folder
        self.branch = branch
        self.lastActive = lastActive
        self.turns = turns
        self.model = model
        self.state = state
        self.holder = holder
        self.chatID = chatID
    }

    init?(inventory json: JSONValue) {
        guard let key = json["key"]?.string, let source = json["source"]?.string,
              json["incognito"]?.bool != true, json["ephemeral"]?.bool != true else { return nil }
        let chatID = json["chatId"]?.string
        if source == "aux", chatID == nil { return nil }
        self.init(key: key, tool: source, title: json["title"]?.string?.nilIfBlank ?? "Untitled session",
                  folder: json["folder"]?.string ?? "", lastActive: json["lastActive"]?.date ?? .distantPast,
                  turns: json["turns"]?.int ?? 0, model: json["model"]?.string,
                  state: chatID == nil ? .none : .inAux, chatID: chatID)
        tokens = json["tokens"]?.int
    }

    init?(json: JSONValue) {
        guard let key = json["key"]?.string, let tool = json["tool"]?.string else { return nil }
        let title = json["title"]?.string?.nilIfBlank ?? json["firstPrompt"]?.string?.nilIfBlank ?? "Untitled session"
        self.init(key: key, tool: tool, title: title, folder: json["cwd"]?.string ?? "", branch: json["branch"]?.string,
                  lastActive: json["lastActive"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) } ?? .distantPast,
                  turns: json["turns"]?.int ?? 0, model: json["model"]?.string,
                  state: json["state"]?.string.flatMap(State.init(rawValue:)) ?? .none, holder: json["holder"]?.string,
                  chatID: json["chatId"]?.string)
    }
}

/// A folder the Mac found other tools' sessions in, with how many each tool keeps there (`nativeSessions.scan`).
public struct RemoteNativeFolder: Sendable, Hashable, Identifiable {
    public var key: String
    public var path: String
    public var name: String
    public var counts: [String: Int]
    public var total: Int
    public var lastActive: Date
    /// The Aux Project whose folder this is.
    public var projectID: String?

    public var id: String { key }

    public init(key: String, path: String, name: String, counts: [String: Int], total: Int, lastActive: Date, projectID: String? = nil) {
        self.key = key
        self.path = path
        self.name = name
        self.counts = counts
        self.total = total
        self.lastActive = lastActive
        self.projectID = projectID
    }

    init?(json: JSONValue) {
        guard let key = json["key"]?.string, let path = json["path"]?.string else { return nil }
        let counts = (json["counts"]?.object ?? [:]).compactMapValues(\.int)
        self.init(key: key, path: path, name: json["name"]?.string ?? URL(fileURLWithPath: path).lastPathComponent, counts: counts,
                  total: json["total"]?.int ?? counts.values.reduce(0, +),
                  lastActive: json["lastActive"]?.double.map { Date(timeIntervalSince1970: $0 / 1000) } ?? .distantPast,
                  projectID: json["projectId"]?.string)
    }
}

/// How a continued session relates to the one it came from (`nativeSessions.continue`'s `mode`).
public enum RemoteContinueMode: String, Sendable, CaseIterable {
    /// The same session: Aux and the tool take turns in it.
    case same
    /// A copy that goes its own way; the tool's session stays as it was.
    case copy
    /// Aux keeps the chat up to date as the tool goes on working in it.
    case follow
}

/// What continuing gave: the chats it opened in Aux and the sessions it couldn't, with why.
public struct RemoteContinueResult: Sendable, Equatable {
    public struct Chat: Sendable, Equatable {
        public var key: String
        public var chatID: String
        public var title: String

        public init(key: String, chatID: String, title: String) {
            self.key = key
            self.chatID = chatID
            self.title = title
        }
    }

    public var chats: [Chat]
    public var failed: [(key: String, reason: String)]

    public init(chats: [Chat], failed: [(key: String, reason: String)] = []) {
        self.chats = chats
        self.failed = failed
    }

    init(json: JSONValue) {
        chats = (json["chats"]?.array ?? []).compactMap { chat in
            guard let key = chat["key"]?.string, let chatID = chat["chatId"]?.string else { return nil }
            return Chat(key: key, chatID: chatID, title: chat["title"]?.string ?? "")
        }
        failed = (json["failed"]?.array ?? []).compactMap { failure in
            failure["key"]?.string.map { ($0, failure["reason"]?.string ?? "It couldn’t be read.") }
        }
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.chats == rhs.chats && lhs.failed.map(\.key) == rhs.failed.map(\.key) && lhs.failed.map(\.reason) == rhs.failed.map(\.reason)
    }
}

private extension String {
    var nilIfBlank: String? { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : self }
}

/// The folders the Mac has found other tools' sessions in so far, and whether it's still looking (`nativeSessions.scan`).
public struct RemoteNativeScan: Sendable, Equatable {
    public var folders: [RemoteNativeFolder]
    /// A scan is under way: more folders and sessions may come.
    public var scanning: Bool

    public init(folders: [RemoteNativeFolder], scanning: Bool = false) {
        self.folders = folders
        self.scanning = scanning
    }
}

public extension RemoteControl {
    /// The Mac's combined inventory excludes private and temporary chats and deduplicates
    /// continued sessions. Older Macs return folders without an inventory.
    func localSessions(host: String) async throws -> (sessions: [RemoteNativeSession], scanning: Bool)? {
        do {
            let result = try await call("nativeSessions.scan", host: host, input: ["inventory": true])
            guard let sessions = result["sessions"]?.array else { return nil }
            return (sessions.compactMap(RemoteNativeSession.init(inventory:)), result["state"]?.string == "scanning")
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" || error.code == "UNSUPPORTED" {
            return nil
        }
    }

    /// The folders other tools have sessions in, or nil from a Mac that can't continue them yet.
    func nativeFolders(host: String) async throws -> RemoteNativeScan? {
        do {
            let result = try await call("nativeSessions.scan", host: host, input: [:])
            return RemoteNativeScan(folders: (result["folders"]?.array ?? []).compactMap(RemoteNativeFolder.init(json:)),
                                    scanning: result["state"]?.string == "scanning")
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" || error.code == "UNSUPPORTED" {
            return nil
        }
    }

    /// Sessions newest first, in one folder (a `RemoteNativeFolder.key`) when given. Nil from a Mac that can't continue them.
    func nativeSessions(folder: String? = nil, query: String? = nil, cursor: String? = nil, limit: Int = 50,
                        host: String) async throws -> (sessions: [RemoteNativeSession], cursor: String?)? {
        var input: [String: JSONValue] = ["limit": .number(Double(limit))]
        if let folder { input["folder"] = .string(folder) }
        if let query, !query.isEmpty { input["query"] = .string(query) }
        if let cursor { input["cursor"] = .string(cursor) }
        do {
            let result = try await call("nativeSessions.list", host: host, input: .object(input))
            return ((result["sessions"]?.array ?? []).compactMap(RemoteNativeSession.init(json:)), result["cursor"]?.string)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" || error.code == "UNSUPPORTED" {
            return nil
        }
    }

    /// Opens each session as an Aux chat. Running it again for the same session updates its chat, never a second one.
    func continueNativeSessions(_ keys: [String], mode: RemoteContinueMode = .same, host: String) async throws -> RemoteContinueResult {
        RemoteContinueResult(json: try await call("nativeSessions.continue", host: host, input: [
            "keys": .array(keys.map(JSONValue.string)), "mode": .string(mode.rawValue),
        ]))
    }
}
