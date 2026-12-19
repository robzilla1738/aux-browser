import Foundation

// MARK: GitHub inbox

/// What the Mac's GitHub inbox lists for one Project: pull requests waiting on the account's review, its own pull
/// requests with failing checks, or issues assigned to it (`code.githubInboxItems`).
public enum RemoteGitHubInboxView: String, Sendable, CaseIterable {
    case reviews, failing, issues
}

/// Which Projects the inbox follows and which list it shows, kept on the Mac (`code.githubInbox`).
public struct RemoteGitHubInboxConfig: Sendable, Equatable {
    public struct Project: Sendable, Hashable, Identifiable {
        public var id: String
        public var name: String
        /// The GitHub account the Project uses, when one is named.
        public var login: String?

        public init(id: String, name: String, login: String? = nil) {
            self.id = id
            self.name = name
            self.login = login
        }
    }

    public var projects: [Project]
    public var chosen: [String]
    public var view: RemoteGitHubInboxView
    public var projectLimit: Int

    public init(projects: [Project], chosen: [String], view: RemoteGitHubInboxView = .reviews, projectLimit: Int = 20) {
        self.projects = projects
        self.chosen = chosen
        self.view = view
        self.projectLimit = projectLimit
    }

    init(json: JSONValue) {
        projects = (json["projects"]?.array ?? []).compactMap { project in
            guard let id = project["id"]?.string, let name = project["name"]?.string else { return nil }
            return Project(id: id, name: name, login: project["login"]?.string)
        }
        chosen = (json["chosen"]?.array ?? []).compactMap(\.string)
        view = json["view"]?.string.flatMap(RemoteGitHubInboxView.init(rawValue:)) ?? .reviews
        projectLimit = json["projectLimit"]?.int ?? 20
    }
}

/// A chat on the Mac linked to a pull request.
public struct RemoteRelatedChat: Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var archived: Bool

    public init(id: String, title: String, archived: Bool = false) {
        self.id = id
        self.title = title
        self.archived = archived
    }
}

/// One Project's part of the inbox: its rows, or why GitHub couldn't be read for it.
public struct RemoteGitHubInboxProject: Sendable, Equatable, Identifiable {
    public enum Problem: String, Sendable {
        case account, access, repository, unavailable, changed, search
    }

    public struct Row: Sendable, Hashable, Identifiable {
        public var id: String
        public var number: Int
        public var title: String
        public var url: URL?
        public var author: String?
        public var draft: Bool
        public var chats: [RemoteRelatedChat]

        public init(id: String, number: Int, title: String, url: URL?, author: String? = nil, draft: Bool = false, chats: [RemoteRelatedChat] = []) {
            self.id = id
            self.number = number
            self.title = title
            self.url = url
            self.author = author
            self.draft = draft
            self.chats = chats
        }
    }

    public var id: String { projectID }
    public var projectID: String
    /// `owner/name` on GitHub.
    public var repository: String?
    public var login: String?
    public var problem: Problem?
    public var rows: [Row]
    /// Where the next page starts, and the listing it belongs to; nil at the end.
    public var more: (cursor: String, scope: String)?

    public init(projectID: String, repository: String? = nil, login: String? = nil, problem: Problem? = nil, rows: [Row] = [],
                more: (cursor: String, scope: String)? = nil) {
        self.projectID = projectID
        self.repository = repository
        self.login = login
        self.problem = problem
        self.rows = rows
        self.more = more
    }

    init?(json: JSONValue) {
        guard let projectID = json["projectId"]?.string else { return nil }
        self.projectID = projectID
        repository = json["repository"]?.string
        login = json["login"]?.string
        problem = json["error"]?.string.map { Problem(rawValue: $0) ?? .search }
        rows = (json["rows"]?.array ?? []).compactMap { row in
            guard let id = row["id"]?.string, let number = row["number"]?.int, let title = row["title"]?.string else { return nil }
            let chats = (row["chats"]?.array ?? []).compactMap { chat -> RemoteRelatedChat? in
                guard let id = chat["id"]?.string else { return nil }
                return RemoteRelatedChat(id: id, title: chat["title"]?.string ?? "", archived: chat["archived"]?.bool ?? false)
            }
            return Row(id: id, number: number, title: title, url: row["url"]?.string.flatMap(URL.init(string:)),
                       author: row["author"]?.string, draft: row["draft"]?.bool ?? false, chats: chats)
        }
        if let cursor = json["cursor"]?.string, let scope = json["scope"]?.string { more = (cursor, scope) }
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.projectID == rhs.projectID && lhs.repository == rhs.repository && lhs.login == rhs.login && lhs.problem == rhs.problem
            && lhs.rows == rhs.rows && lhs.more?.cursor == rhs.more?.cursor && lhs.more?.scope == rhs.more?.scope
    }
}

// MARK: Pull request review

/// The pull request a review is written against: the exact head and base it was read at, and the account writing it.
public struct RemotePullRequestRevision: Sendable, Equatable {
    public var number: Int
    /// `owner/name`, or `host/owner/name` on GitHub Enterprise.
    public var repository: String
    public var login: String
    public var head: String
    public var base: String
    public var title: String
    public var author: String?
    public var isOpen: Bool

    public var isOwn: Bool { author?.lowercased() == login.lowercased() }

    public init(number: Int, repository: String, login: String, head: String, base: String, title: String, author: String? = nil, isOpen: Bool = true) {
        self.number = number
        self.repository = repository
        self.login = login
        self.head = head
        self.base = base
        self.title = title
        self.author = author
        self.isOpen = isOpen
    }

    init?(json: JSONValue?) {
        guard let json, let number = json["number"]?.int, let head = json["head"]?.string, let base = json["base"]?.string else { return nil }
        self.init(number: number, repository: json["repository"]?["selector"]?.string ?? "", login: json["login"]?.string ?? "",
                  head: head, base: base, title: json["title"]?.string ?? "", author: json["author"]?.string, isOpen: json["open"]?.bool ?? true)
    }

    /// Whether `other` is the same pull request at the same revision for the same account: a draft written against one
    /// can't be submitted against another.
    public func matches(_ other: Self) -> Bool {
        head == other.head && base == other.base && login.lowercased() == other.login.lowercased() && repository == other.repository
    }
}

public enum RemoteReviewSide: String, Sendable, Hashable { case left = "LEFT", right = "RIGHT" }

public enum RemoteReviewVerdict: String, Sendable, CaseIterable { case comment, approve, requestChanges }

/// A line comment in a review: a line (or lines) of the original (left) or changed (right) side of a file.
public struct RemoteReviewNote: Sendable, Hashable {
    public var path: String
    public var side: RemoteReviewSide
    public var line: Int
    public var startLine: Int?
    public var body: String

    public init(path: String, side: RemoteReviewSide, line: Int, startLine: Int? = nil, body: String) {
        self.path = path
        self.side = side
        self.line = line
        self.startLine = startLine
        self.body = body
    }

    init?(json: JSONValue) {
        guard let path = json["path"]?.string, let side = json["side"]?.string.flatMap(RemoteReviewSide.init(rawValue:)),
              let line = json["line"]?.int else { return nil }
        self.init(path: path, side: side, line: line, startLine: json["startLine"]?.int, body: json["body"]?.string ?? "")
    }

    var json: JSONValue {
        var object: [String: JSONValue] = ["path": .string(path), "side": .string(side.rawValue), "line": .number(Double(line)), "body": .string(body)]
        if let startLine, startLine != line { object["startLine"] = .number(Double(startLine)) }
        return .object(object)
    }
}

/// A review saved on the Mac and not yet on GitHub.
public struct RemoteReviewDraft: Sendable, Equatable {
    public var id: String
    public var revision: RemotePullRequestRevision
    public var verdict: RemoteReviewVerdict
    public var body: String
    public var notes: [RemoteReviewNote]
    /// A submit started and didn't finish: submitting again finishes the same pending GitHub review.
    public var submitting: Bool

    public init(id: String, revision: RemotePullRequestRevision, verdict: RemoteReviewVerdict, body: String, notes: [RemoteReviewNote], submitting: Bool = false) {
        self.id = id
        self.revision = revision
        self.verdict = verdict
        self.body = body
        self.notes = notes
        self.submitting = submitting
    }

    init?(json: JSONValue?) {
        guard let json, let id = json["id"]?.string, let revision = RemotePullRequestRevision(json: json["revision"]) else { return nil }
        self.init(id: id, revision: revision, verdict: json["verdict"]?.string.flatMap(RemoteReviewVerdict.init(rawValue:)) ?? .comment,
                  body: json["body"]?.string ?? "", notes: (json["notes"]?.array ?? []).compactMap(RemoteReviewNote.init(json:)),
                  submitting: json["submitting"]?.bool ?? false)
    }
}

/// A pull request as the review screen reads it: its revision, any saved draft, its files, and the one asked for.
public struct RemoteReviewSnapshot: Sendable, Equatable {
    public struct File: Sendable, Hashable, Identifiable {
        public var path: String
        public var status: String
        public var id: String { path }
        public var name: String { path.split(separator: "/").last.map(String.init) ?? path }

        public init(path: String, status: String = "modified") {
            self.path = path
            self.status = status
        }
    }

    /// A file's patch, each line carrying its number on the side(s) it's on.
    public struct Hunk: Sendable, Equatable {
        public struct Line: Sendable, Equatable {
            public var text: String
            public var left: Int?
            public var right: Int?

            public init(text: String, left: Int? = nil, right: Int? = nil) {
                self.text = text
                self.left = left
                self.right = right
            }
        }
        public var header: String
        public var lines: [Line]

        public init(header: String, lines: [Line]) {
            self.header = header
            self.lines = lines
        }
    }

    public var revision: RemotePullRequestRevision
    public var draft: RemoteReviewDraft?
    public var files: [File]
    public var file: (path: String, hunks: [Hunk])?

    public init(revision: RemotePullRequestRevision, draft: RemoteReviewDraft? = nil, files: [File], file: (path: String, hunks: [Hunk])? = nil) {
        self.revision = revision
        self.draft = draft
        self.files = files
        self.file = file
    }

    init?(json: JSONValue) {
        guard let revision = RemotePullRequestRevision(json: json["revision"]) else { return nil }
        self.revision = revision
        draft = RemoteReviewDraft(json: json["draft"])
        files = (json["files"]?.array ?? []).compactMap { file in
            file["path"]?.string.map { File(path: $0, status: file["status"]?.string ?? "modified") }
        }
        if let file = json["file"], let path = file["path"]?.string {
            let hunks = (file["hunks"]?.array ?? []).map { hunk in
                Hunk(header: hunk["header"]?.string ?? "", lines: (hunk["lines"]?.array ?? []).map {
                    Hunk.Line(text: $0["text"]?.string ?? "", left: $0["left"]?.int, right: $0["right"]?.int)
                })
            }
            self.file = (path, hunks)
        }
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.revision == rhs.revision && lhs.draft == rhs.draft && lhs.files == rhs.files
            && lhs.file?.path == rhs.file?.path && lhs.file?.hunks == rhs.file?.hunks
    }
}

/// What's happened on the pull request on GitHub: which files the account has viewed, and the review discussions.
public struct RemoteReviewActivity: Sendable, Equatable {
    public enum Viewed: String, Sendable { case viewed = "VIEWED", unviewed = "UNVIEWED", dismissed = "DISMISSED" }

    public struct Thread: Sendable, Equatable, Identifiable {
        public struct Comment: Sendable, Equatable, Identifiable {
            public var id: String
            public var body: String
            public var author: String?
            public var url: URL?

            public init(id: String, body: String, author: String? = nil, url: URL? = nil) {
                self.id = id
                self.body = body
                self.author = author
                self.url = url
            }
        }
        public var id: String
        public var path: String
        public var line: Int?
        public var startLine: Int?
        public var side: RemoteReviewSide
        public var isResolved: Bool
        public var isOutdated: Bool
        public var canReply: Bool
        public var canResolve: Bool
        public var canReopen: Bool
        public var comments: [Comment]

        public init(id: String, path: String, line: Int?, startLine: Int? = nil, side: RemoteReviewSide = .right, isResolved: Bool = false,
                    isOutdated: Bool = false, canReply: Bool = true, canResolve: Bool = true, canReopen: Bool = false, comments: [Comment]) {
            self.id = id
            self.path = path
            self.line = line
            self.startLine = startLine
            self.side = side
            self.isResolved = isResolved
            self.isOutdated = isOutdated
            self.canReply = canReply
            self.canResolve = canResolve
            self.canReopen = canReopen
            self.comments = comments
        }
    }

    public var revision: RemotePullRequestRevision
    public var viewed: [String: Viewed]
    public var threads: [Thread]

    public init(revision: RemotePullRequestRevision, viewed: [String: Viewed] = [:], threads: [Thread] = []) {
        self.revision = revision
        self.viewed = viewed
        self.threads = threads
    }

    init?(json: JSONValue) {
        guard let revision = RemotePullRequestRevision(json: json["revision"]) else { return nil }
        self.revision = revision
        viewed = Dictionary((json["viewed"]?.array ?? []).compactMap { file in
            guard let path = file["path"]?.string else { return nil }
            return (path, file["viewerViewedState"]?.string.flatMap(Viewed.init(rawValue:)) ?? .unviewed)
        }, uniquingKeysWith: { first, _ in first })
        threads = (json["threads"]?.array ?? []).compactMap { thread in
            guard let id = thread["id"]?.string, let path = thread["path"]?.string else { return nil }
            return Thread(id: id, path: path, line: thread["line"]?.int, startLine: thread["startLine"]?.int,
                          side: thread["diffSide"]?.string.flatMap(RemoteReviewSide.init(rawValue:)) ?? .right,
                          isResolved: thread["isResolved"]?.bool ?? false, isOutdated: thread["isOutdated"]?.bool ?? false,
                          canReply: thread["viewerCanReply"]?.bool ?? false, canResolve: thread["viewerCanResolve"]?.bool ?? false,
                          canReopen: thread["viewerCanUnresolve"]?.bool ?? false,
                          comments: (thread["recent"]?["nodes"]?.array ?? []).compactMap { comment in
                              guard let id = comment["id"]?.string else { return nil }
                              return Thread.Comment(id: id, body: comment["body"]?.string ?? "", author: comment["author"]?["login"]?.string,
                                                    url: comment["url"]?.string.flatMap(URL.init(string:)))
                          })
        }
    }
}

/// Something done on GitHub from the review screen, at the revision being reviewed.
public enum RemoteReviewOperation: Sendable, Equatable {
    case markViewed(path: String)
    case markUnviewed(path: String)
    case reply(threadID: String, body: String)
    case resolve(threadID: String)
    case reopen(threadID: String)

    var input: [String: JSONValue] {
        switch self {
        case .markViewed(let path): ["action": "markViewed", "path": .string(path)]
        case .markUnviewed(let path): ["action": "markUnviewed", "path": .string(path)]
        case .reply(let thread, let body): ["action": "replyThread", "threadId": .string(thread), "body": .string(body)]
        case .resolve(let thread): ["action": "resolveThread", "threadId": .string(thread)]
        case .reopen(let thread): ["action": "reopenThread", "threadId": .string(thread)]
        }
    }
}

public extension RemoteControl {
    func gitHubInbox(host: String) async throws -> RemoteGitHubInboxConfig {
        RemoteGitHubInboxConfig(json: try await call("code.githubInbox", host: host, input: [:]))
    }

    func setGitHubInbox(view: RemoteGitHubInboxView? = nil, projectIDs: [String]? = nil, host: String) async throws -> RemoteGitHubInboxConfig {
        var input: [String: JSONValue] = [:]
        if let view { input["view"] = .string(view.rawValue) }
        if let projectIDs { input["projectIds"] = .array(projectIDs.map(JSONValue.string)) }
        return RemoteGitHubInboxConfig(json: try await call("code.setGithubInbox", host: host, input: .object(input)))
    }

    /// Every chosen Project's rows, or, with `more`, the next page of one of them.
    func gitHubInboxItems(_ view: RemoteGitHubInboxView, more: (projectID: String, cursor: String, scope: String)? = nil,
                          host: String) async throws -> [RemoteGitHubInboxProject] {
        var input: [String: JSONValue] = ["view": .string(view.rawValue)]
        if let more { input["more"] = ["projectId": .string(more.projectID), "cursor": .string(more.cursor), "scope": .string(more.scope)] }
        return (try await call("code.githubInboxItems", host: host, input: .object(input)).array ?? []).compactMap(RemoteGitHubInboxProject.init(json:))
    }

    /// The pull request linked to the chat, with `path`'s patch when one is asked for.
    func reviewSnapshot(of session: String, number: Int, path: String? = nil, host: String) async throws -> RemoteReviewSnapshot {
        var input: [String: JSONValue] = ["sessionId": .string(session), "number": .number(Double(number))]
        if let path { input["path"] = .string(path) }
        guard let snapshot = RemoteReviewSnapshot(json: try await call("code.reviewSnapshot", host: host, input: .object(input))) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t send this pull request’s revision.")
        }
        return snapshot
    }

    func saveReview(of session: String, revision: RemotePullRequestRevision, draftID: String?, verdict: RemoteReviewVerdict, body: String,
                    notes: [RemoteReviewNote], host: String) async throws -> RemoteReviewDraft {
        var input: [String: JSONValue] = [
            "sessionId": .string(session), "number": .number(Double(revision.number)), "action": "save",
            "head": .string(revision.head), "base": .string(revision.base), "verdict": .string(verdict.rawValue), "body": .string(body),
            "notes": .array(notes.map(\.json)),
        ]
        if let draftID { input["draftId"] = .string(draftID) }
        guard let draft = RemoteReviewDraft(json: try await call("code.reviewDraft", host: host, input: .object(input))) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t save the review.")
        }
        return draft
    }

    /// Puts the saved draft on GitHub. → the review's address, when GitHub gives one.
    func submitReview(of session: String, number: Int, draftID: String, host: String) async throws -> URL? {
        let result = try await call("code.reviewDraft", host: host, input: [
            "sessionId": .string(session), "number": .number(Double(number)), "action": "publish", "draftId": .string(draftID),
        ])
        return result["url"]?.string.flatMap(URL.init(string:))
    }

    func discardReview(of session: String, number: Int, draftID: String, host: String) async throws {
        _ = try await call("code.reviewDraft", host: host, input: [
            "sessionId": .string(session), "number": .number(Double(number)), "action": "discard", "draftId": .string(draftID),
        ])
    }

    func reviewActivity(of session: String, number: Int, host: String) async throws -> RemoteReviewActivity {
        guard let activity = RemoteReviewActivity(json: try await call("code.reviewActivity", host: host, input: [
            "sessionId": .string(session), "number": .number(Double(number)),
        ])) else { throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac didn’t send the review discussion.") }
        return activity
    }

    func reviewOperation(_ operation: RemoteReviewOperation, of session: String, revision: RemotePullRequestRevision, host: String) async throws {
        var input = operation.input
        input["sessionId"] = .string(session)
        input["number"] = .number(Double(revision.number))
        input["head"] = .string(revision.head)
        input["base"] = .string(revision.base)
        input["commandId"] = .string(UUID().uuidString.lowercased())
        _ = try await call("code.reviewOperation", host: host, input: .object(input))
    }
}
