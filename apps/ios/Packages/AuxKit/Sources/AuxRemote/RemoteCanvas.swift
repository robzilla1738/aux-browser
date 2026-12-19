import Foundation

/// Artifact content kind supported by the Mac `canvas` namespace (`apps/daemon/src/tools/canvas.ts`).
public enum RemoteCanvasKind: String, Sendable, Equatable, Hashable, CaseIterable {
    case html
    case svg
    case markdown
    case react

    public var label: String {
        switch self {
        case .html: "HTML"
        case .svg: "SVG"
        case .markdown: "Markdown"
        case .react: "React"
        }
    }

    public var defaultLanguage: String {
        switch self {
        case .html: "html"
        case .svg: "svg"
        case .markdown: "markdown"
        case .react: "tsx"
        }
    }

    public var symbolName: String {
        switch self {
        case .html: "globe"
        case .svg: "square.on.circle"
        case .markdown: "doc.richtext"
        case .react: "chevron.left.forwardslash.chevron.right"
        }
    }
}

public enum RemoteCanvasAuthor: String, Sendable, Equatable, Hashable {
    case agent
    case user
}

private func parseEpochOrISODate(_ value: JSONValue?) -> Date? {
    if let number = value?.double, number.isFinite, number > 0 {
        return Date(timeIntervalSince1970: number > 1e11 ? number / 1000 : number)
    }
    return value?.date
}

/// Summary row returned by `canvas.list`.
public struct RemoteCanvasArtifactSummary: Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var kind: RemoteCanvasKind
    public var language: String?
    public var currentVersion: Int
    public var versionCount: Int
    public var sizeBytes: Int
    public var createdAt: Date?
    public var updatedAt: Date?

    public init(id: String, title: String, kind: RemoteCanvasKind, language: String? = nil,
                currentVersion: Int = 1, versionCount: Int = 1, sizeBytes: Int = 0,
                createdAt: Date? = nil, updatedAt: Date? = nil) {
        self.id = id
        self.title = title
        self.kind = kind
        self.language = language
        self.currentVersion = currentVersion
        self.versionCount = versionCount
        self.sizeBytes = sizeBytes
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        let kind = json["kind"]?.text.flatMap { RemoteCanvasKind(rawValue: $0.lowercased()) } ?? .html
        self.init(
            id: id,
            title: json["title"]?.text ?? id,
            kind: kind,
            language: json["language"]?.text,
            currentVersion: max(1, json["currentVersion"]?.int ?? 1),
            versionCount: max(1, json["versionCount"]?.int ?? json["currentVersion"]?.int ?? 1),
            sizeBytes: max(0, json["sizeBytes"]?.int ?? 0),
            createdAt: parseEpochOrISODate(json["createdAt"]),
            updatedAt: parseEpochOrISODate(json["updatedAt"])
        )
    }
}

/// Full artifact payload returned by `canvas.get`, `canvas.update`, and `canvas.revert`.
public struct RemoteCanvasArtifact: Sendable, Equatable, Hashable, Identifiable {
    public var id: String
    public var sessionID: String
    public var title: String
    public var kind: RemoteCanvasKind
    public var language: String?
    public var currentVersion: Int
    public var version: Int
    public var versionCount: Int
    public var content: String
    public var summary: String?
    public var author: RemoteCanvasAuthor
    public var createdAt: Date?
    public var updatedAt: Date?

    public init(id: String, sessionID: String, title: String, kind: RemoteCanvasKind, language: String? = nil,
                currentVersion: Int = 1, version: Int = 1, versionCount: Int = 1, content: String,
                summary: String? = nil, author: RemoteCanvasAuthor = .agent,
                createdAt: Date? = nil, updatedAt: Date? = nil) {
        self.id = id
        self.sessionID = sessionID
        self.title = title
        self.kind = kind
        self.language = language
        self.currentVersion = currentVersion
        self.version = version
        self.versionCount = versionCount
        self.content = content
        self.summary = summary
        self.author = author
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty, let content = json["content"]?.string else { return nil }
        let kind = json["kind"]?.text.flatMap { RemoteCanvasKind(rawValue: $0.lowercased()) } ?? .html
        let current = max(1, json["currentVersion"]?.int ?? 1)
        let version = max(1, json["version"]?.int ?? current)
        let author = json["author"]?.text.flatMap { RemoteCanvasAuthor(rawValue: $0.lowercased()) } ?? .agent
        self.init(
            id: id,
            sessionID: json["sessionId"]?.text ?? "",
            title: json["title"]?.text ?? id,
            kind: kind,
            language: json["language"]?.text,
            currentVersion: current,
            version: version,
            versionCount: max(1, json["versionCount"]?.int ?? current),
            content: content,
            summary: json["summary"]?.text,
            author: author,
            createdAt: parseEpochOrISODate(json["createdAt"]),
            updatedAt: parseEpochOrISODate(json["updatedAt"])
        )
    }

    public var summaryRecord: RemoteCanvasArtifactSummary {
        RemoteCanvasArtifactSummary(
            id: id,
            title: title,
            kind: kind,
            language: language,
            currentVersion: currentVersion,
            versionCount: versionCount,
            sizeBytes: content.utf8.count,
            createdAt: createdAt,
            updatedAt: updatedAt
        )
    }
}

/// One historical version entry from `canvas.versions`.
public struct RemoteCanvasVersion: Sendable, Equatable, Hashable, Identifiable {
    public var version: Int
    public var summary: String?
    public var author: RemoteCanvasAuthor
    public var createdAt: Date?
    public var sizeBytes: Int

    public var id: Int { version }

    public init(version: Int, summary: String? = nil, author: RemoteCanvasAuthor = .agent,
                createdAt: Date? = nil, sizeBytes: Int = 0) {
        self.version = version
        self.summary = summary
        self.author = author
        self.createdAt = createdAt
        self.sizeBytes = sizeBytes
    }

    public init?(json: JSONValue) {
        guard let version = json["version"]?.int, version >= 1 else { return nil }
        let author = json["author"]?.text.flatMap { RemoteCanvasAuthor(rawValue: $0.lowercased()) } ?? .agent
        self.init(
            version: version,
            summary: json["summary"]?.text,
            author: author,
            createdAt: parseEpochOrISODate(json["createdAt"]),
            sizeBytes: max(0, json["sizeBytes"]?.int ?? 0)
        )
    }
}

/// Full version list payload returned by `canvas.versions`.
public struct RemoteCanvasVersionsResult: Sendable, Equatable, Hashable {
    public var artifactID: String
    public var title: String
    public var kind: RemoteCanvasKind
    public var currentVersion: Int
    public var versions: [RemoteCanvasVersion]

    public init(artifactID: String, title: String, kind: RemoteCanvasKind, currentVersion: Int,
                versions: [RemoteCanvasVersion]) {
        self.artifactID = artifactID
        self.title = title
        self.kind = kind
        self.currentVersion = currentVersion
        self.versions = versions
    }

    public init?(json: JSONValue) {
        guard let artifactID = json["artifactId"]?.text, !artifactID.isEmpty else { return nil }
        let kind = json["kind"]?.text.flatMap { RemoteCanvasKind(rawValue: $0.lowercased()) } ?? .html
        self.init(
            artifactID: artifactID,
            title: json["title"]?.text ?? artifactID,
            kind: kind,
            currentVersion: max(1, json["currentVersion"]?.int ?? 1),
            versions: (json["versions"]?.array ?? []).compactMap(RemoteCanvasVersion.init(json:))
        )
    }
}

/// Unified diff between two versions returned by `canvas.diff`.
public struct RemoteCanvasDiff: Sendable, Equatable, Hashable {
    public var artifactID: String
    public var fromVersion: Int
    public var toVersion: Int
    public var diff: String
    public var linesAdded: Int
    public var linesDeleted: Int

    public init(artifactID: String, fromVersion: Int, toVersion: Int, diff: String,
                linesAdded: Int, linesDeleted: Int) {
        self.artifactID = artifactID
        self.fromVersion = fromVersion
        self.toVersion = toVersion
        self.diff = diff
        self.linesAdded = linesAdded
        self.linesDeleted = linesDeleted
    }

    public init?(json: JSONValue) {
        guard let artifactID = json["artifactId"]?.text, !artifactID.isEmpty,
              let fromVersion = json["fromVersion"]?.int,
              let toVersion = json["toVersion"]?.int,
              let diff = json["diff"]?.string else { return nil }
        self.init(
            artifactID: artifactID,
            fromVersion: fromVersion,
            toVersion: toVersion,
            diff: diff,
            linesAdded: max(0, json["linesAdded"]?.int ?? 0),
            linesDeleted: max(0, json["linesDeleted"]?.int ?? 0)
        )
    }
}

/// Live `session:canvas-updated` bus event payload emitted when an artifact is created, updated, or reverted.
public struct RemoteCanvasUpdatedEvent: Sendable, Equatable, Hashable {
    public enum Action: String, Sendable, Equatable, Hashable {
        case created
        case updated
        case reverted
    }

    public var accountID: Int?
    public var sessionID: String
    public var artifactID: String
    public var title: String
    public var kind: RemoteCanvasKind
    public var version: Int
    public var action: Action
    public var updatedAt: Date?

    public init(accountID: Int? = nil, sessionID: String, artifactID: String, title: String,
                kind: RemoteCanvasKind, version: Int, action: Action, updatedAt: Date? = nil) {
        self.accountID = accountID
        self.sessionID = sessionID
        self.artifactID = artifactID
        self.title = title
        self.kind = kind
        self.version = version
        self.action = action
        self.updatedAt = updatedAt
    }

    public init?(json: JSONValue) {
        guard let sessionID = json["sessionId"]?.text, !sessionID.isEmpty,
              let artifactID = json["artifactId"]?.text, !artifactID.isEmpty else { return nil }
        let kind = json["kind"]?.text.flatMap { RemoteCanvasKind(rawValue: $0.lowercased()) } ?? .html
        let action = json["action"]?.text.flatMap { Action(rawValue: $0.lowercased()) } ?? .updated
        self.init(
            accountID: json["accountId"]?.int,
            sessionID: sessionID,
            artifactID: artifactID,
            title: json["title"]?.text ?? artifactID,
            kind: kind,
            version: max(1, json["version"]?.int ?? 1),
            action: action,
            updatedAt: parseEpochOrISODate(json["updatedAt"])
        )
    }
}

public extension RemoteControl {
    /// Lists interactive Canvas artifacts for `session` (`canvas.list`). Returns `[]` cleanly on older Macs.
    func canvasList(in session: String, host: String) async throws -> [RemoteCanvasArtifactSummary] {
        do {
            let result = try await call("canvas.list", host: host, input: ["sessionId": .string(session)])
            return (result["artifacts"]?.array ?? []).compactMap(RemoteCanvasArtifactSummary.init(json:))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    /// Reads one Canvas artifact (latest or a specific `version`) via `canvas.get`. Returns nil on older Macs.
    func canvasGet(in session: String, artifactID: String, version: Int? = nil, host: String) async throws -> RemoteCanvasArtifact? {
        var input: [String: JSONValue] = ["sessionId": .string(session), "artifactId": .string(artifactID)]
        if let version { input["version"] = .number(Double(version)) }
        do {
            return RemoteCanvasArtifact(json: try await call("canvas.get", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Lists all versions of a Canvas artifact (`canvas.versions`). Returns nil on older Macs.
    func canvasVersions(in session: String, artifactID: String, host: String) async throws -> RemoteCanvasVersionsResult? {
        do {
            let result = try await call("canvas.versions", host: host, input: ["sessionId": .string(session), "artifactId": .string(artifactID)])
            return RemoteCanvasVersionsResult(json: result)
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Computes a unified diff between two versions of a Canvas artifact (`canvas.diff`). Returns nil on older Macs.
    func canvasDiff(in session: String, artifactID: String, fromVersion: Int, toVersion: Int? = nil, host: String) async throws -> RemoteCanvasDiff? {
        var input: [String: JSONValue] = [
            "sessionId": .string(session),
            "artifactId": .string(artifactID),
            "fromVersion": .number(Double(fromVersion)),
        ]
        if let toVersion { input["toVersion"] = .number(Double(toVersion)) }
        do {
            return RemoteCanvasDiff(json: try await call("canvas.diff", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Saves a user edit or creates a new Canvas artifact (`canvas.update`).
    func canvasUpdate(in session: String, artifactID: String? = nil, title: String? = nil, kind: RemoteCanvasKind? = nil,
                      language: String? = nil, content: String, summary: String? = nil, host: String) async throws -> RemoteCanvasArtifact {
        var input: [String: JSONValue] = ["sessionId": .string(session), "content": .string(content)]
        if let artifactID, !artifactID.isEmpty { input["artifactId"] = .string(artifactID) }
        if let title, !title.isEmpty { input["title"] = .string(title) }
        if let kind { input["kind"] = .string(kind.rawValue) }
        if let language, !language.isEmpty { input["language"] = .string(language) }
        if let summary, !summary.isEmpty { input["summary"] = .string(summary) }
        let result = try await call("canvas.update", host: host, input: .object(input))
        guard let artifact = RemoteCanvasArtifact(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac saved the canvas but sent back an unexpected reply.")
        }
        return artifact
    }

    /// Non-destructively reverts a Canvas artifact to an earlier version (`canvas.revert`).
    func canvasRevert(in session: String, artifactID: String, version: Int, host: String) async throws -> RemoteCanvasArtifact {
        let result = try await call("canvas.revert", host: host, input: [
            "sessionId": .string(session),
            "artifactId": .string(artifactID),
            "version": .number(Double(version)),
        ])
        guard let artifact = RemoteCanvasArtifact(json: result) else {
            throw RemoteError(code: "BAD_RESPONSE", message: "Your Mac reverted the canvas but sent back an unexpected reply.")
        }
        return artifact
    }
}
