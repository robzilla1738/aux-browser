import Foundation

// MARK: Hunk Staging (`code.stageHunk`, `code.stagedFiles`)

public enum RemoteHunkStageAction: String, Sendable, Equatable {
    case stage
    case unstage
}

public struct RemoteHunkStageResult: Sendable, Equatable {
    public var ok: Bool
    public var path: String
    public var action: RemoteHunkStageAction
    public var staged: Bool
    public var stagedFiles: [String]

    public init(ok: Bool, path: String, action: RemoteHunkStageAction, staged: Bool, stagedFiles: [String] = []) {
        self.ok = ok
        self.path = path
        self.action = action
        self.staged = staged
        self.stagedFiles = stagedFiles
    }

    public init(json: JSONValue) {
        ok = json["ok"]?.bool ?? true
        path = json["path"]?.text ?? ""
        action = json["action"]?.text.flatMap(RemoteHunkStageAction.init(rawValue:)) ?? .stage
        staged = json["staged"]?.bool ?? (action == .stage)
        stagedFiles = (json["stagedFiles"]?.array ?? []).compactMap(\.text)
    }
}

public struct RemoteStagedFile: Sendable, Equatable, Hashable, Identifiable {
    public var path: String
    public var status: String
    public var staged: Bool
    public var unstaged: Bool

    public var id: String { path }

    public init(path: String, status: String = "M", staged: Bool, unstaged: Bool) {
        self.path = path
        self.status = status
        self.staged = staged
        self.unstaged = unstaged
    }

    public init?(json: JSONValue) {
        guard let path = json["path"]?.text, !path.isEmpty else { return nil }
        self.init(
            path: path,
            status: json["status"]?.text ?? "M",
            staged: json["staged"]?.bool ?? false,
            unstaged: json["unstaged"]?.bool ?? false
        )
    }
}

public struct RemoteStagedFilesResult: Sendable, Equatable {
    public var files: [RemoteStagedFile]
    public var stagedFiles: [String]

    public init(files: [RemoteStagedFile] = [], stagedFiles: [String] = []) {
        self.files = files
        self.stagedFiles = stagedFiles
    }

    public init(json: JSONValue) {
        files = (json["files"]?.array ?? []).compactMap(RemoteStagedFile.init(json:))
        stagedFiles = (json["stagedFiles"]?.array ?? []).compactMap(\.text)
    }
}

// MARK: PR CI Checks & Logs (`code.prChecks`, `code.prCheckLog`)

public struct RemotePRCheck: Sendable, Equatable, Hashable, Identifiable {
    public enum Status: String, Sendable, Equatable, Hashable {
        case passing, failing, pending, skipped, neutral, unknown

        init(wire: String?) {
            switch wire?.lowercased() {
            case "pass", "passing", "success", "completed": self = .passing
            case "fail", "failing", "failure", "error", "timed_out", "action_required", "action-required", "startup_failure": self = .failing
            case "pending", "in_progress", "queued", "waiting", "requested": self = .pending
            case "skipped", "cancelled", "canceled": self = .skipped
            case "neutral": self = .neutral
            default: self = .unknown
            }
        }
    }

    public var name: String
    public var status: Status
    public var rawStatus: String
    public var url: URL?
    public var required: Bool
    public var runID: String?
    public var jobID: String?
    public var isActions: Bool
    public var hasLog: Bool

    public var id: String { "\(name)::\(jobID ?? runID ?? rawStatus)" }

    public init(name: String, status: Status, rawStatus: String? = nil, url: URL? = nil, required: Bool = false,
                runID: String? = nil, jobID: String? = nil, isActions: Bool = false, hasLog: Bool = false) {
        self.name = name
        self.status = status
        self.rawStatus = rawStatus ?? status.rawValue
        self.url = url
        self.required = required
        self.runID = runID
        self.jobID = jobID
        self.isActions = isActions
        self.hasLog = hasLog
    }

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text, !name.isEmpty else { return nil }
        let raw = json["status"]?.text ?? json["state"]?.text ?? "unknown"
        let parsedURL = json["url"]?.text.flatMap(URL.init(string:)).flatMap {
            ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil
        }
        self.init(
            name: name,
            status: Status(wire: raw),
            rawStatus: raw,
            url: parsedURL,
            required: json["required"]?.bool ?? false,
            runID: json["runId"]?.text ?? json["runId"]?.int.map(String.init),
            jobID: json["jobId"]?.text ?? json["jobId"]?.int.map(String.init),
            isActions: json["isActions"]?.bool ?? false,
            hasLog: json["hasLog"]?.bool ?? false
        )
    }
}

public struct RemotePRChecksResult: Sendable, Equatable {
    public var number: Int
    public var title: String
    public var url: URL?
    public var headSha: String?
    public var state: String?
    public var checks: [RemotePRCheck]

    public init(number: Int, title: String, url: URL? = nil, headSha: String? = nil, state: String? = nil,
                checks: [RemotePRCheck] = []) {
        self.number = number
        self.title = title
        self.url = url
        self.headSha = headSha
        self.state = state
        self.checks = checks
    }

    public init?(json: JSONValue) {
        guard case .object = json else { return nil }
        let number = json["number"]?.int ?? 0
        let url = json["url"]?.text.flatMap(URL.init(string:)).flatMap {
            ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil
        }
        self.init(
            number: number,
            title: json["title"]?.text ?? "PR #\(number)",
            url: url,
            headSha: json["headSha"]?.text,
            state: json["state"]?.text,
            checks: (json["checks"]?.array ?? []).compactMap(RemotePRCheck.init(json:))
        )
    }

    public var failingChecks: [RemotePRCheck] { checks.filter { $0.status == .failing } }
    public var pendingChecks: [RemotePRCheck] { checks.filter { $0.status == .pending } }
    public var passingChecks: [RemotePRCheck] { checks.filter { $0.status == .passing } }
}

public struct RemotePRCheckLog: Sendable, Equatable {
    public var number: Int
    public var check: String
    public var status: String
    public var url: URL?
    public var log: String
    public var errors: [String]
    public var truncated: Bool

    public init(number: Int, check: String, status: String = "failing", url: URL? = nil,
                log: String, errors: [String] = [], truncated: Bool = false) {
        self.number = number
        self.check = check
        self.status = status
        self.url = url
        self.log = log
        self.errors = errors
        self.truncated = truncated
    }

    public init(json: JSONValue) {
        number = json["number"]?.int ?? 0
        check = json["check"]?.text ?? "Check"
        status = json["status"]?.text ?? "failing"
        url = json["url"]?.text.flatMap(URL.init(string:)).flatMap {
            ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil
        }
        log = json["log"]?.text ?? ""
        errors = (json["errors"]?.array ?? []).compactMap(\.text)
        truncated = json["truncated"]?.bool ?? false
    }

    /// Clean chat prompt ready to send to the agent to diagnose and fix this failing CI check.
    public var promptForChat: String {
        var lines = ["Fix the failing CI check `\(check)` on PR #\(number)."]
        if let url { lines.append("Check URL: \(url.absoluteString)") }
        if !errors.isEmpty {
            lines.append("\nKey errors:\n" + errors.prefix(10).map { "- \($0)" }.joined(separator: "\n"))
        }
        let body = log.trimmingCharacters(in: .whitespacesAndNewlines)
        if !body.isEmpty {
            lines.append("\nCI log:\n```\n\(body)\n```")
        }
        return lines.joined(separator: "\n")
    }
}

// MARK: Merge Conflicts (`code.conflicts`)

public struct RemoteConflictFile: Sendable, Equatable, Hashable, Identifiable {
    public var path: String
    public var status: String
    public var conflictMarkers: Int
    public var preview: String?

    public var id: String { path }

    public init(path: String, status: String = "UU", conflictMarkers: Int = 0, preview: String? = nil) {
        self.path = path
        self.status = status
        self.conflictMarkers = conflictMarkers
        self.preview = preview
    }

    public init?(json: JSONValue) {
        guard let path = json["path"]?.text, !path.isEmpty else { return nil }
        self.init(
            path: path,
            status: json["status"]?.text ?? "UU",
            conflictMarkers: json["conflictMarkers"]?.int ?? 0,
            preview: json["preview"]?.text
        )
    }
}

public struct RemoteConflictsResult: Sendable, Equatable {
    public var hasConflicts: Bool
    public var operation: String?
    public var branch: String?
    public var base: String?
    public var files: [RemoteConflictFile]
    public var prompt: String?

    public init(hasConflicts: Bool, operation: String? = nil, branch: String? = nil, base: String? = nil,
                files: [RemoteConflictFile] = [], prompt: String? = nil) {
        self.hasConflicts = hasConflicts
        self.operation = operation
        self.branch = branch
        self.base = base
        self.files = files
        self.prompt = prompt
    }

    public init(json: JSONValue) {
        let parsedFiles = (json["files"]?.array ?? []).compactMap(RemoteConflictFile.init(json:))
        hasConflicts = json["hasConflicts"]?.bool ?? !parsedFiles.isEmpty
        operation = json["operation"]?.text
        branch = json["branch"]?.text
        base = json["base"]?.text
        files = parsedFiles
        prompt = json["prompt"]?.text
    }

    /// Ready-to-send prompt asking the agent to resolve the current conflicts safely.
    public var resolvePrompt: String {
        if let prompt, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return prompt }
        let fileList = files.map { "- `\($0.path)`" }.joined(separator: "\n")
        let op = operation ?? "git merge/rebase"
        return "Resolve the \(op) conflicts in this checkout, verify the build and tests pass, and summarize the resolution:\n\(fileList)"
    }
}

// MARK: Composer `@` Context Fetchers (`code.contextDiff`, `code.contextCommits`, `code.contextConsole`, `code.contextNetwork`)

public struct RemoteContextDiff: Sendable, Equatable {
    public var scope: String
    public var files: [String]
    public var stat: String
    public var diff: String
    public var truncated: Bool

    public init(scope: String, files: [String] = [], stat: String = "", diff: String = "", truncated: Bool = false) {
        self.scope = scope
        self.files = files
        self.stat = stat
        self.diff = diff
        self.truncated = truncated
    }

    public init(json: JSONValue) {
        scope = json["scope"]?.text ?? "unstaged"
        files = (json["files"]?.array ?? []).compactMap { $0.text ?? $0["path"]?.text }
        stat = json["stat"]?.text ?? ""
        diff = json["diff"]?.text ?? ""
        truncated = json["truncated"]?.bool ?? false
    }

    public var formattedForPrompt: String {
        let heading = scope == "staged" ? "Staged diff" : "Git diff (\(scope))"
        if diff.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "\(heading): no changes."
        }
        return "\(heading):\n```diff\n\(diff)\n```"
    }
}

public struct RemoteContextCommits: Sendable, Equatable {
    public struct Commit: Sendable, Equatable, Hashable, Identifiable {
        public var sha: String
        public var shortSha: String
        public var subject: String
        public var author: String?
        public var date: String?
        public var relativeDate: String?

        public var id: String { sha }

        public init(sha: String, shortSha: String? = nil, subject: String, author: String? = nil,
                    date: String? = nil, relativeDate: String? = nil) {
            self.sha = sha
            self.shortSha = shortSha ?? String(sha.prefix(7))
            self.subject = subject
            self.author = author
            self.date = date
            self.relativeDate = relativeDate
        }

        public init?(json: JSONValue) {
            guard let sha = json["sha"]?.text, !sha.isEmpty else { return nil }
            self.init(
                sha: sha,
                shortSha: json["shortSha"]?.text ?? String(sha.prefix(7)),
                subject: json["subject"]?.text ?? "",
                author: json["author"]?.text,
                date: json["date"]?.text,
                relativeDate: json["relativeDate"]?.text
            )
        }
    }

    public var branch: String?
    public var commits: [Commit]
    public var detail: String?

    public init(branch: String? = nil, commits: [Commit] = [], detail: String? = nil) {
        self.branch = branch
        self.commits = commits
        self.detail = detail
    }

    public init(json: JSONValue) {
        branch = json["branch"]?.text
        commits = (json["commits"]?.array ?? []).compactMap(Commit.init(json:))
        detail = json["detail"]?.text ?? json["detail"]?["diff"]?.text
    }

    public var formattedForPrompt: String {
        if let detail, !detail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "Commit details:\n```diff\n\(detail)\n```"
        }
        let header = branch.map { "Recent commits on `\($0)`:" } ?? "Recent commits:"
        let rows = commits.prefix(15).map { "- `\($0.shortSha)` \($0.subject)" + ($0.relativeDate.map { " (\($0))" } ?? "") }
        return ([header] + rows).joined(separator: "\n")
    }
}

public struct RemoteContextConsole: Sendable, Equatable {
    public struct Entry: Sendable, Equatable, Identifiable {
        public var id: String
        public var level: String
        public var text: String
        public var source: String?

        public init(id: String = UUID().uuidString, level: String, text: String, source: String? = nil) {
            self.id = id
            self.level = level
            self.text = text
            self.source = source
        }

        public init?(json: JSONValue, index: Int) {
            let text = json["text"]?.text ?? json["message"]?.text ?? json.text ?? ""
            guard !text.isEmpty else { return nil }
            self.init(
                id: json["id"]?.text ?? "c\(index)",
                level: json["level"]?.text ?? json["type"]?.text ?? "log",
                text: text,
                source: json["url"]?.text ?? json["source"]?.text
            )
        }
    }

    public var available: Bool
    public var targetID: String?
    public var url: String?
    public var entries: [Entry]
    public var errorCount: Int
    public var warningCount: Int

    public init(available: Bool = true, targetID: String? = nil, url: String? = nil,
                entries: [Entry] = [], errorCount: Int = 0, warningCount: Int = 0) {
        self.available = available
        self.targetID = targetID
        self.url = url
        self.entries = entries
        self.errorCount = errorCount
        self.warningCount = warningCount
    }

    public init(json: JSONValue) {
        available = json["available"]?.bool ?? true
        targetID = json["targetId"]?.text
        url = json["url"]?.text
        entries = (json["entries"]?.array ?? []).enumerated().compactMap { Entry(json: $1, index: $0) }
        errorCount = json["errorCount"]?.int ?? entries.filter { $0.level == "error" }.count
        warningCount = json["warningCount"]?.int ?? entries.filter { $0.level == "warning" || $0.level == "warn" }.count
    }

    public var formattedForPrompt: String {
        guard available, !entries.isEmpty else { return "Browser console: no recent entries." }
        let header = url.map { "Browser console (\($0)):" } ?? "Browser console:"
        let lines = entries.suffix(30).map { "[\($0.level)] \($0.text)" }
        return "\(header)\n```\n\(lines.joined(separator: "\n"))\n```"
    }
}

public struct RemoteContextNetwork: Sendable, Equatable {
    public struct Entry: Sendable, Equatable, Identifiable {
        public var id: String
        public var method: String
        public var url: String
        public var status: Int?
        public var durationMs: Int?
        public var error: String?

        public init(id: String = UUID().uuidString, method: String = "GET", url: String,
                    status: Int? = nil, durationMs: Int? = nil, error: String? = nil) {
            self.id = id
            self.method = method
            self.url = url
            self.status = status
            self.durationMs = durationMs
            self.error = error
        }

        public init?(json: JSONValue, index: Int) {
            guard let url = json["url"]?.text, !url.isEmpty else { return nil }
            let failedText = json["failed"]?.text
            let failedFlag = json["failed"]?.bool == true
            self.init(
                id: json["id"]?.text ?? json["requestId"]?.text ?? "n\(index)",
                method: json["method"]?.text ?? "GET",
                url: url,
                status: json["status"]?.int,
                durationMs: json["durationMs"]?.int ?? json["ms"]?.int,
                error: json["error"]?.text ?? json["errorText"]?.text ?? failedText ?? (failedFlag ? "Failed" : nil)
            )
        }
    }

    public var available: Bool
    public var targetID: String?
    public var url: String?
    public var capturing: Bool
    public var entries: [Entry]
    public var failedCount: Int

    public init(available: Bool = true, targetID: String? = nil, url: String? = nil, capturing: Bool = false,
                entries: [Entry] = [], failedCount: Int = 0) {
        self.available = available
        self.targetID = targetID
        self.url = url
        self.capturing = capturing
        self.entries = entries
        self.failedCount = failedCount
    }

    public init(json: JSONValue) {
        available = json["available"]?.bool ?? true
        targetID = json["targetId"]?.text
        url = json["url"]?.text
        capturing = json["capturing"]?.bool ?? false
        entries = (json["entries"]?.array ?? []).enumerated().compactMap { Entry(json: $1, index: $0) }
        failedCount = json["failedCount"]?.int ?? entries.filter { ($0.status ?? 0) >= 400 || $0.error != nil }.count
    }

    public var formattedForPrompt: String {
        guard available, !entries.isEmpty else { return "Browser network: no captured requests." }
        let header = url.map { "Browser network (\($0)):" } ?? "Browser network:"
        let lines = entries.suffix(30).map { entry in
            let code = entry.status.map(String.init) ?? (entry.error ?? "pending")
            let ms = entry.durationMs.map { " (\($0)ms)" } ?? ""
            return "\(entry.method) \(entry.url) -> \(code)\(ms)"
        }
        return "\(header)\n```\n\(lines.joined(separator: "\n"))\n```"
    }
}

public extension RemoteControl {
    /// Stages or unstages one hunk (or line range / patch) in the working tree (`code.stageHunk`).
    func stageHunk(in session: String, path: String, action: RemoteHunkStageAction,
                   patch: String? = nil, hunkIndex: Int? = nil, lineRange: ClosedRange<Int>? = nil,
                   commandID: String? = nil, host: String) async throws -> RemoteHunkStageResult {
        var input: [String: JSONValue] = [
            "sessionId": .string(session),
            "path": .string(path),
            "action": .string(action.rawValue),
        ]
        if let patch { input["patch"] = .string(patch) }
        if let hunkIndex { input["hunkIndex"] = .number(Double(hunkIndex)) }
        if let lineRange {
            input["lineRange"] = ["start": .number(Double(lineRange.lowerBound)), "end": .number(Double(lineRange.upperBound))]
        }
        if let commandID { input["commandId"] = .string(commandID) }
        return RemoteHunkStageResult(json: try await call("code.stageHunk", host: host, input: .object(input)))
    }

    /// Reads currently staged and unstaged file status (`code.stagedFiles`). Returns nil on older Macs.
    func stagedFiles(of session: String, host: String) async throws -> RemoteStagedFilesResult? {
        do {
            return RemoteStagedFilesResult(json: try await call("code.stagedFiles", host: host, input: ["sessionId": .string(session)]))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Reads CI checks for the chat's linked PR (or `number`) (`code.prChecks`). Returns nil on older Macs.
    func prChecks(of session: String, number: Int? = nil, host: String) async throws -> RemotePRChecksResult? {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let number { input["number"] = .number(Double(number)) }
        do {
            return RemotePRChecksResult(json: try await call("code.prChecks", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Reads a failing/running PR CI check's log (`code.prCheckLog`).
    func prCheckLog(of session: String, number: Int? = nil, check: String? = nil, runID: String? = nil,
                    jobID: String? = nil, maxLines: Int? = nil, maxChars: Int? = nil, host: String) async throws -> RemotePRCheckLog {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let number { input["number"] = .number(Double(number)) }
        if let check { input["check"] = .string(check) }
        if let runID { input["runId"] = .string(runID) }
        if let jobID { input["jobId"] = .string(jobID) }
        if let maxLines { input["maxLines"] = .number(Double(maxLines)) }
        if let maxChars { input["maxChars"] = .number(Double(maxChars)) }
        return RemotePRCheckLog(json: try await call("code.prCheckLog", host: host, input: .object(input)))
    }

    /// Detects active git merge/rebase/cherry-pick conflicts (`code.conflicts`). Returns nil on older Macs.
    func codeConflicts(of session: String, worktree: String? = nil, host: String) async throws -> RemoteConflictsResult? {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let worktree { input["worktree"] = .string(worktree) }
        do {
            return RemoteConflictsResult(json: try await call("code.conflicts", host: host, input: .object(input)))
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Fetches diff text for `@diff` / `@staged` composer mentions (`code.contextDiff`).
    func contextDiff(of session: String, scope: String = "unstaged", paths: [String]? = nil, maxChars: Int? = nil,
                     host: String) async throws -> RemoteContextDiff {
        var input: [String: JSONValue] = ["sessionId": .string(session), "scope": .string(scope)]
        if let paths, !paths.isEmpty { input["paths"] = .array(paths.map(JSONValue.string)) }
        if let maxChars { input["maxChars"] = .number(Double(maxChars)) }
        return RemoteContextDiff(json: try await call("code.contextDiff", host: host, input: .object(input)))
    }

    /// Fetches recent commits or one commit's diff for `@commits` composer mentions (`code.contextCommits`).
    func contextCommits(of session: String, limit: Int = 15, query: String? = nil, sha: String? = nil,
                        host: String) async throws -> RemoteContextCommits {
        var input: [String: JSONValue] = ["sessionId": .string(session), "limit": .number(Double(limit))]
        if let query, !query.isEmpty { input["query"] = .string(query) }
        if let sha, !sha.isEmpty { input["sha"] = .string(sha) }
        return RemoteContextCommits(json: try await call("code.contextCommits", host: host, input: .object(input)))
    }

    /// Fetches browser console entries for `@console` composer mentions (`code.contextConsole`).
    func contextConsole(of session: String, targetID: String? = nil, levels: [String]? = nil, limit: Int? = nil,
                        host: String) async throws -> RemoteContextConsole {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if let targetID { input["targetId"] = .string(targetID) }
        if let levels, !levels.isEmpty { input["levels"] = .array(levels.map(JSONValue.string)) }
        if let limit { input["limit"] = .number(Double(limit)) }
        return RemoteContextConsole(json: try await call("code.contextConsole", host: host, input: .object(input)))
    }

    /// Fetches browser network requests for `@network` composer mentions (`code.contextNetwork`).
    func contextNetwork(of session: String, targetID: String? = nil, failedOnly: Bool = false, filter: String? = nil,
                        limit: Int? = nil, host: String) async throws -> RemoteContextNetwork {
        var input: [String: JSONValue] = ["sessionId": .string(session), "failedOnly": .bool(failedOnly)]
        if let targetID { input["targetId"] = .string(targetID) }
        if let filter, !filter.isEmpty { input["filter"] = .string(filter) }
        if let limit { input["limit"] = .number(Double(limit)) }
        return RemoteContextNetwork(json: try await call("code.contextNetwork", host: host, input: .object(input)))
    }
}
