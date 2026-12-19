import Foundation

public struct RemoteGitHubIssue: Sendable, Hashable, Identifiable {
    public enum State: String, Sendable {
        case open = "OPEN"
        case closed = "CLOSED"
    }

    public enum Filter: String, Sendable, CaseIterable {
        case open, closed, all
    }

    public let number: Int
    public let title: String
    public let url: URL
    public let state: State
    public let linked: Bool
    public var id: Int { number }
    public var repository: String { url.pathComponents[1...2].joined(separator: "/") }

    public init?(json: JSONValue) {
        guard let number = json["number"]?.int, number > 0, let title = json["title"]?.text,
              let state = json["state"]?.string.flatMap(State.init(rawValue:)),
              let url = githubIssueURL(json["url"]?.string), url.pathComponents.count == 5,
              url.pathComponents[3] == "issues", Int(url.pathComponents[4]) == number else { return nil }
        self.number = number
        self.title = title
        self.url = url
        self.state = state
        linked = json["linked"]?.bool == true
    }
}

public struct RemoteGitHubIssueDetails: Sendable, Equatable {
    public let issue: RemoteGitHubIssue
    public let body: String
    public let labels: [String]
    public let assignees: [String]

    public init?(json: JSONValue) {
        guard let issue = RemoteGitHubIssue(json: json) else { return nil }
        self.issue = issue
        body = json["body"]?.string ?? ""
        labels = (json["labels"]?.array ?? []).compactMap { $0["name"]?.text }
        assignees = (json["assignees"]?.array ?? []).compactMap { $0["login"]?.text }
    }
}

public struct RemoteGitHubIssueDraft: Sendable, Equatable {
    public enum Action: String, Sendable {
        case create, edit, comment, close, reopen
    }

    public enum Reason: String, Sendable, CaseIterable {
        case completed
        case notPlanned = "not planned"
    }

    public struct Fields: Sendable, Equatable {
        public var title: String?
        public var body: String?
        public var reason: Reason?
        public var addLabels: [String]
        public var removeLabels: [String]
        public var addAssignees: [String]
        public var removeAssignees: [String]

        public init(title: String? = nil, body: String? = nil, reason: Reason? = nil, addLabels: [String] = [],
                    removeLabels: [String] = [], addAssignees: [String] = [], removeAssignees: [String] = []) {
            self.title = title
            self.body = body
            self.reason = reason
            self.addLabels = addLabels
            self.removeLabels = removeLabels
            self.addAssignees = addAssignees
            self.removeAssignees = removeAssignees
        }

        init(json: JSONValue) {
            self.init(title: json["title"]?.string, body: json["body"]?.string, reason: json["reason"]?.string.flatMap(Reason.init(rawValue:)),
                      addLabels: json["addLabels"]?.array?.compactMap(\.text) ?? [],
                      removeLabels: json["removeLabels"]?.array?.compactMap(\.text) ?? [],
                      addAssignees: json["addAssignees"]?.array?.compactMap(\.text) ?? [],
                      removeAssignees: json["removeAssignees"]?.array?.compactMap(\.text) ?? [])
        }

        var fields: [String: JSONValue] {
            var output: [String: JSONValue] = [:]
            if let title { output["title"] = .string(title) }
            if let body { output["body"] = .string(body) }
            if let reason { output["reason"] = .string(reason.rawValue) }
            for (name, values) in [("addLabels", addLabels), ("removeLabels", removeLabels),
                                   ("addAssignees", addAssignees), ("removeAssignees", removeAssignees)] where !values.isEmpty {
                output[name] = .array(values.map(JSONValue.string))
            }
            return output
        }
    }

    public let action: Action
    public let number: Int?
    public let fields: Fields

    public init(action: Action, number: Int? = nil, fields: Fields = .init()) {
        self.action = action
        self.number = number
        self.fields = fields
    }

    var json: JSONValue {
        var draft = fields.fields
        draft["action"] = .string(action.rawValue)
        if let number { draft["number"] = .number(Double(number)) }
        return .object(draft)
    }
}

public struct RemoteGitHubIssuePreview: Sendable, Equatable {
    public let revision: String
    public let repository: String
    public let host: String?
    public let login: String
    public let number: Int?
    public let title: String?
    public let fields: RemoteGitHubIssueDraft.Fields

    public init?(json: JSONValue) {
        guard let revision = json["revision"]?.string, revision.utf8.count == 64,
              revision.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }),
              let repository = json["repository"]?.text, let login = json["login"]?.text,
              case .object = json["fields"] else { return nil }
        self.revision = revision
        self.repository = repository
        host = json["host"]?.text
        self.login = login
        number = json["number"]?.int
        title = json["title"]?.text
        fields = .init(json: json["fields"] ?? [:])
    }

    public func matches(_ issue: RemoteGitHubIssue) -> Bool {
        guard number == issue.number, repository.caseInsensitiveCompare(issue.repository) == .orderedSame else { return false }
        return host.map { $0.caseInsensitiveCompare(issue.url.host ?? "") == .orderedSame } ?? true
    }
}

public struct RemoteGitHubIssuePublication: Sendable, Equatable {
    public let draft: RemoteGitHubIssueDraft
    public let preview: RemoteGitHubIssuePreview
    public let commandID: UUID

    public init(draft: RemoteGitHubIssueDraft, preview: RemoteGitHubIssuePreview, commandID: UUID = UUID()) {
        self.draft = draft
        self.preview = preview
        self.commandID = commandID
    }
}

public struct RemoteGitHubIssueReceipt: Sendable, Equatable {
    public let url: URL?

    public init?(json: JSONValue) {
        guard let raw = json["url"]?.string else { return nil }
        url = githubIssueURL(raw)
    }
}

private func githubIssueURL(_ value: String?) -> URL? {
    guard let value, let url = URL(string: value), url.scheme == "https", url.host != nil,
          url.user == nil, url.password == nil else { return nil }
    return url
}

public extension RemoteControl {
    func gitHubIssues(in session: String, host: String, matching query: String, filter: RemoteGitHubIssue.Filter) async throws -> [RemoteGitHubIssue] {
        var input: [String: JSONValue] = ["sessionId": .string(session), "state": .string(filter.rawValue)]
        if !query.isEmpty { input["query"] = .string(query) }
        let result = try await call("code.issues", host: host, input: .object(input))
        guard let issues = result["issues"]?.array else { throw Self.unexpectedGitHubIssue }
        return issues.compactMap(RemoteGitHubIssue.init(json:))
    }

    func gitHubIssue(_ number: Int, in session: String, host: String) async throws -> RemoteGitHubIssueDetails {
        let result = try await call("code.issueDetails", host: host, input: ["sessionId": .string(session), "number": .number(Double(number))])
        guard let details = RemoteGitHubIssueDetails(json: result), details.issue.number == number else { throw Self.unexpectedGitHubIssue }
        return details
    }

    func previewGitHubIssue(_ draft: RemoteGitHubIssueDraft, in session: String, host: String) async throws -> RemoteGitHubIssuePublication {
        let result = try await call("code.issuePreview", host: host, input: ["sessionId": .string(session), "draft": draft.json])
        guard let preview = RemoteGitHubIssuePreview(json: result), preview.number == draft.number else { throw Self.unexpectedGitHubIssue }
        return .init(draft: draft, preview: preview)
    }

    func publishGitHubIssue(_ publication: RemoteGitHubIssuePublication, in session: String, host: String) async throws -> RemoteGitHubIssueReceipt {
        let result = try await call("code.issuePublish", host: host, input: [
            "sessionId": .string(session), "draft": publication.draft.json, "revision": .string(publication.preview.revision),
            "commandId": .string(publication.commandID.uuidString),
        ])
        guard let receipt = RemoteGitHubIssueReceipt(json: result) else { throw Self.unexpectedGitHubIssue }
        return receipt
    }

    private static var unexpectedGitHubIssue: RemoteError {
        RemoteError(code: "BAD_RESPONSE", message: "Your Mac sent an unexpected GitHub issue response.")
    }
}
