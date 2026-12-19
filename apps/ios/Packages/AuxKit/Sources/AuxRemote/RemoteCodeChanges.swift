import Foundation

/// Where one of a chat's turns started: the checkpoint the Mac took before the message that began it (`code.checkpoints`).
public struct RemoteTurnCheckpoint: Sendable, Hashable, Identifiable {
    /// The user message that started the turn, as the Mac's transcript names it.
    public var messageID: String
    public var at: Date

    public var id: String { messageID }

    public init(messageID: String, at: Date) {
        self.messageID = messageID
        self.at = at
    }

    init?(json: JSONValue) {
        guard let messageID = json["messageId"]?.text, let at = json["at"]?.double else { return nil }
        self.init(messageID: messageID, at: Date(timeIntervalSince1970: at / 1000))
    }
}

/// One turn's files and, for those asked for, their patches (`code.diff`).
public struct RemoteTurnDiff: Sendable, Equatable {
    public var files: [RemoteChangedFile]
    public var patches: [String: RemoteFileDiff]

    public init(files: [RemoteChangedFile], patches: [String: RemoteFileDiff] = [:]) {
        self.files = files
        self.patches = patches
    }

    init(json: JSONValue) {
        let rows = json["files"]?.array ?? []
        files = rows.compactMap(RemoteChangedFile.init(json:))
        patches = Dictionary(rows.compactMap { row in
            guard let path = row["path"]?.string, let patch = row["patch"]?.string else { return nil }
            return (path, RemoteFileDiff(patch: patch, isBinary: row["binary"]?.bool ?? false))
        }, uniquingKeysWith: { first, _ in first })
    }
}

/// What a commit would take, as the Mac's commit dialog lists it (`code.commitPreview`): every changed file, and the
/// checkout's revision, which a commit names so it never takes files that changed after they were reviewed.
public struct RemoteCommitPreview: Sendable, Equatable {
    public struct File: Sendable, Hashable, Identifiable {
        public enum Status: String, Sendable { case added = "A", modified = "M", deleted = "D", renamed = "R" }
        public var path: String
        public var status: Status
        public var previous: String?

        public var id: String { path }
        public var name: String { path.split(separator: "/").last.map(String.init) ?? path }
        public var folder: String { path.split(separator: "/").dropLast().joined(separator: "/") }

        public init(path: String, status: Status, previous: String? = nil) {
            self.path = path
            self.status = status
            self.previous = previous
        }
    }

    public var revision: String
    public var files: [File]
    /// Paths currently staged in git's index (`code.commitPreview.stagedFiles`).
    public var stagedFiles: [String]

    public init(revision: String, files: [File], stagedFiles: [String] = []) {
        self.revision = revision
        self.files = files
        self.stagedFiles = stagedFiles
    }

    init?(json: JSONValue) {
        guard let revision = json["revision"]?.string, !revision.isEmpty else { return nil }
        self.revision = revision
        files = (json["files"]?.array ?? []).compactMap { file in
            guard let path = file["path"]?.string else { return nil }
            let code = file["status"]?.string?.prefix(1).uppercased() ?? "M"
            return File(path: path, status: File.Status(rawValue: code) ?? .modified, previous: file["previous"]?.string)
        }
        stagedFiles = (json["stagedFiles"]?.array ?? []).compactMap(\.text)
    }
}

/// Which changes to commit or summarize (`code.gitAction`, `code.suggestCommit`).
public enum RemoteCommitScope: Sendable, Equatable {
    case all
    case paths([String])
    case staged

    var json: JSONValue {
        switch self {
        case .all: ["all": true]
        case .paths(let paths): ["paths": .array(paths.map(JSONValue.string))]
        case .staged: ["staged": true]
        }
    }
}

/// What to do after a commit, as the Mac's primary git action offers (`code.gitAction`).
public enum RemoteCommitFollowUp: String, Sendable, CaseIterable {
    case none = "commit"
    case push = "commit_push"
    case pullRequest = "commit_push_pr"
}

public extension RemoteControl {
    /// The turns this chat can show or rewind to, newest first.
    func checkpoints(of session: String, host: String) async throws -> [RemoteTurnCheckpoint] {
        let result = try await call("code.checkpoints", host: host, input: ["sessionId": .string(session)])
        return (result["checkpoints"]?.array ?? []).compactMap(RemoteTurnCheckpoint.init(json:))
    }

    /// One turn's changes, from the checkpoint before `messageID` to the next one (or now, for the latest turn), with the
    /// patches of `paths` (the Mac sends at most 50 at a time).
    func turnDiff(of session: String, from messageID: String, paths: [String] = [], host: String) async throws -> RemoteTurnDiff {
        var input: [String: JSONValue] = ["sessionId": .string(session), "from": .string(messageID)]
        if !paths.isEmpty { input["paths"] = .array(paths.map(JSONValue.string)) }
        return RemoteTurnDiff(json: try await call("code.diff", host: host, input: .object(input)))
    }

    /// The branch against its base with the patches of `paths` (at most 50) in the same answer, on a Mac that lists
    /// `code-compare-paths-v1`.
    func branchDiff(of session: String, paths: [String], host: String) async throws -> RemoteTurnDiff {
        let input: JSONValue = ["sessionId": .string(session), "paths": .array(paths.map(JSONValue.string))]
        return RemoteTurnDiff(json: try await call("code.compare", host: host, input: input, requiring: .codeComparePaths))
    }

    func commitPreview(of session: String, host: String) async throws -> RemoteCommitPreview {
        let result = try await call("code.commitPreview", host: host, input: ["sessionId": .string(session)])
        guard let preview = RemoteCommitPreview(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t send a checkout revision for committing.")
        }
        return preview
    }

    /// Commits `paths` (all of the preview's files when nil) at the reviewed revision, then pushes or opens a pull request
    /// draft as asked. A blank message lets the chat's model write one, as on the Mac.
    func commit(_ session: String, paths: [String]?, revision: String, message: String, then followUp: RemoteCommitFollowUp = .none,
                host: String) async throws -> JSONValue {
        let scope: RemoteCommitScope = paths.map(RemoteCommitScope.paths) ?? .all
        return try await commit(session, scope: scope, revision: revision, message: message, then: followUp, host: host)
    }

    /// Commits a specific scope (`.all`, `.paths`, or `.staged` for hunk-staged changes) at the reviewed revision.
    func commit(_ session: String, scope: RemoteCommitScope, revision: String, message: String, then followUp: RemoteCommitFollowUp = .none,
                host: String) async throws -> JSONValue {
        var input: [String: JSONValue] = [
            "sessionId": .string(session),
            "action": .string(followUp.rawValue),
            "scope": scope.json,
            "revision": .string(revision),
        ]
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { input["message"] = .string(trimmed) }
        return try await call("code.gitAction", host: host, input: .object(input))
    }

    /// A commit message for the chosen files, written by the chat's own model (`code.suggestCommit`).
    func suggestCommitMessage(_ session: String, paths: [String]?, revision: String, host: String) async throws -> String {
        let scope: RemoteCommitScope = paths.map(RemoteCommitScope.paths) ?? .all
        return try await suggestCommitMessage(session, scope: scope, revision: revision, host: host)
    }

    /// A commit message for a specific scope (`.all`, `.paths`, or `.staged`), written by the chat's own model.
    func suggestCommitMessage(_ session: String, scope: RemoteCommitScope, revision: String, host: String) async throws -> String {
        let result = try await call("code.suggestCommit", host: host, input: [
            "sessionId": .string(session),
            "scope": scope.json,
            "revision": .string(revision),
        ])
        guard let message = result["message"]?.string else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t write a commit message.")
        }
        return message
    }
}
