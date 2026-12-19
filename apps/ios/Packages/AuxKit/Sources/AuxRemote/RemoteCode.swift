import Foundation

/// What a Mac says it can do beyond the base protocol (`remoteControl.status`). The phone asks for these only from a
/// Mac that lists them: the sealed relay ends the whole channel over a call it doesn't allow.
public enum RemoteFeature: String, Sendable {
    case widgets = "widgets-v1"
    case widgetEvents = "widgets-events-v1"
    case widgetState = "widgets-state-v1"
    case chatGoals = "chat-goals-v1"
    /// A prompt acknowledgment arrives only after the Mac can recognize the same command after a restart.
    case durableChatCommand = "durable-chat-command-v1"
    /// The Mac can create a chat and durably admit its first prompt in one repeatable request.
    case taskStartRequestID = "task-start-request-id-v1"
    /// Reconnect repairs history using the same bounded turn queries the phone can page.
    case chatResync = "chat-resync-v1"
    /// Full-text search over a Mac's chat messages (`chats.search`).
    case chatSearch = "chat-search-v1"
    /// Private HTTPS origins for chat-owned services the Mac has shared using Tailscale Serve.
    case tailscalePreviews = "tailscale-preview-v1"
    /// Open registered project servers over a directly paired link.
    case pairedPreviews = "paired-preview-v1"
    /// The Mac can safely reuse a direct preview peer for multiple logical preview sockets.
    case pairedPreviewMultiplex = "paired-preview-multiplex-v1"
    case previewReadyAlerts = "preview-ready-alerts-v1"
    case liveViewStream = "live-view-stream-v1"
    /// A project’s editable recognition vocabulary shared with its paired phones.
    case dictationVocabulary = "dictation-vocabulary-v1"
    /// Project dictation vocabulary accepts up to 100 terms (matching Apple Speech guidance).
    case dictationVocabulary100 = "dictation-vocabulary-100-v1"
    /// A version 3 session whose transport ended continues on a new one in one round trip (RemoteReattach.swift).
    case sealedReattach = "sealed-reattach-v1"
    /// Sealed/direct RPC responses exceeding 8 MiB can stream in authenticated 512 KiB segments.
    case sealedRpcSegmentation = "sealed-rpc-seg-v1"
    /// Evidence files can be bound to the question they answer.
    case questionEvidence = "question-evidence-v1"
    /// Codex questions can be answered while the chat continues doing other work.
    case codexAsyncQuestions = "codex-async-questions-v1"
    /// The Mac can report usage and recently observed limits for its Aux chats.
    case modelUsageReport = "model-usage-report-v1"
    /// Per-session options and suggested commands from the connected ACP provider.
    case acpThreadControls = "acp-thread-controls-v1"
    /// GitHub issues can be read and reviewed before a write from a Mac chat.
    case gitHubIssueWrites = "github-issue-writes-v1"
    /// The selected paired Mac can deliver stage-only ActivityKit updates.
    case liveActivityStage = "live-activity-stage-v1"
    case concurrentLiveActivities = "live-activities-concurrent-v1"
    /// The Project’s selected repositories, working-tree diffs, and worktree chats.
    case projectRepositoryReview = "project-repository-review-v1"
    /// Interactive results from configured MCP servers.
    case mcpApps = "mcp-apps-v1"
    /// The chat's changed files and their diffs (`code.status`, `code.changes`, `code.compare`, `code.fileDiff`).
    case codeReview = "code-review-v1"
    /// Plan mode on a chat that's already open (`models.providerCliPlan`, `models.providerCliSetPlan`).
    case planMode = "cli-plan-mode-v1"
    case atomicPlanApproval = "atomic-plan-approval-v1"
    /// A paired phone can clone a GitHub link into a new Project (`projects.planGitHubClone`, `projects.cloneGitHub`).
    case projectClone = "project-clone-v1"
    /// Stopping a dev server the chat's agent started (`code.clearScript`).
    case devServerStop = "dev-server-stop-v1"
    /// Per-Space browser bookmarks read and edit (`remoteControl.bookmarks`).
    case bookmarksSync = "bookmarks-sync-v1"
    /// Bidirectional multiplexed WebSocket/stream transport for interactive Mac terminals.
    case terminalStream = "terminal-stream-v1"
    /// A Project's files, search and one file without a chat (`projectId` on `code.files`, `code.searchFiles`, `code.file`).
    case codeProjectFiles = "code-project-files-v1"
    /// The branch's patches in `code.compare`'s own answer (`paths`), in place of one `code.fileDiff` per file.
    case codeComparePaths = "code-compare-paths-v1"
    /// Swarms: a task run as a team of agents on one board (the `swarm.*` procedures).
    case swarm = "swarm-v1"
    /// The Mac's `swarm:*` events on the event bus. Relay-gated: the Mac lists it only while its relay carries the
    /// `swarm:*` pattern, since a relay that doesn't ends the whole sealed channel for the socket.
    case swarmEvents = "swarm-events-v1"
}

/// A dev server the chat's agent started (`dev_server`) that still runs on the Mac (`code.status` `devServers`).
public struct RemoteDevServer: Sendable, Equatable, Identifiable {
    public var id: String
    public var command: String
    /// The ports it listens on; the first is where it's open.
    public var ports: [Int]

    public init(id: String, command: String, ports: [Int] = []) {
        self.id = id
        self.command = command
        self.ports = ports
    }

    init?(json: JSONValue) {
        guard let id = json["id"]?.text, let command = json["command"]?.text else { return nil }
        self.init(id: id, command: command, ports: (json["ports"]?.array ?? []).compactMap(\.int))
    }

    /// Where the desktop says it runs: `localhost:<port>`, or its command before it listens.
    public var address: String { ports.first.map { "localhost:\($0)" } ?? command }
}

/// A linked GitHub Pull Request or Issue attached to a coding thread (`code.subject` / `code.status.subject`).
public enum RemoteCodeSubject: Sendable, Equatable, Hashable {
    case pull(number: Int, title: String, url: URL?, state: String, checks: String?, review: String?, unresolvedComments: Int)
    case issue(number: Int, title: String, url: URL?, state: String)

    public init?(json: JSONValue?) {
        guard let json, !json.isNull, let kind = json["kind"]?.string, let number = json["number"]?.int else { return nil }
        let title = json["title"]?.text ?? "#\(number)"
        let url = json["url"]?.text.flatMap(URL.init(string:)).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
        let state = json["state"]?.text ?? "open"
        switch kind {
        case "pull":
            self = .pull(
                number: number,
                title: title,
                url: url,
                state: state,
                checks: json["checks"]?.text,
                review: json["review"]?.text,
                unresolvedComments: json["unresolvedComments"]?.int ?? 0
            )
        case "issue":
            self = .issue(number: number, title: title, url: url, state: state)
        default:
            return nil
        }
    }

    public var url: URL? {
        switch self {
        case .pull(_, _, let url, _, _, _, _), .issue(_, _, let url, _): url
        }
    }

    public var number: Int {
        switch self {
        case .pull(let number, _, _, _, _, _, _), .issue(let number, _, _, _): number
        }
    }

    public var isPullRequest: Bool {
        if case .pull = self { return true }
        return false
    }

    /// Compact monochrome chip label for the thread header (`PR #42 · Passing` or `Issue #18`).
    public var chipLabel: String {
        switch self {
        case .pull(let number, _, _, let state, let checks, let review, let unresolved):
            var parts = ["PR #\(number)"]
            if state == "merged" {
                parts.append("Merged")
            } else if state == "draft" {
                parts.append("Draft")
            } else if state == "closed" {
                parts.append("Closed")
            } else if let checks {
                switch checks {
                case "passing": parts.append("Checks passing")
                case "failing": parts.append("Checks failing")
                case "pending": parts.append("Checks pending")
                default: break
                }
            }
            if state == "open" {
                if review == "approved" { parts.append("Approved") }
                else if review == "changes-requested" { parts.append("Changes requested") }
                if unresolved > 0 { parts.append("\(unresolved) unresolved") }
            }
            return parts.joined(separator: " · ")
        case .issue(let number, _, _, let state):
            return state == "closed" ? "Issue #\(number) · Closed" : "Issue #\(number)"
        }
    }
}

/// One branch layer inside a stacked PR chain (`code.stackStatus`).
public struct RemoteStackLayer: Sendable, Equatable, Hashable, Identifiable {
    public struct PRSummary: Sendable, Equatable, Hashable {
        public var number: Int
        public var url: URL?
        public var state: String
        public var checks: String?
        public var review: String?

        public init(number: Int, url: URL? = nil, state: String = "open", checks: String? = nil, review: String? = nil) {
            self.number = number
            self.url = url
            self.state = state
            self.checks = checks
            self.review = review
        }

        public init?(json: JSONValue?) {
            guard let json, !json.isNull, let number = json["number"]?.int else { return nil }
            let url = json["url"]?.text.flatMap(URL.init(string:)).flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
            self.init(number: number, url: url, state: json["state"]?.text ?? "open",
                      checks: json["checks"]?.text, review: json["review"]?.text)
        }
    }

    public var position: Int
    public var branch: String
    public var base: String
    public var head: String
    public var ahead: Int
    public var behind: Int
    public var isCurrent: Bool
    public var worktreePath: String?
    public var pr: PRSummary?

    public var id: String { branch }

    public init(position: Int, branch: String, base: String, head: String = "", ahead: Int = 0, behind: Int = 0,
                isCurrent: Bool = false, worktreePath: String? = nil, pr: PRSummary? = nil) {
        self.position = position
        self.branch = branch
        self.base = base
        self.head = head
        self.ahead = ahead
        self.behind = behind
        self.isCurrent = isCurrent
        self.worktreePath = worktreePath
        self.pr = pr
    }

    public init?(json: JSONValue) {
        guard let branch = json["branch"]?.text, let base = json["base"]?.text else { return nil }
        self.init(
            position: json["position"]?.int ?? 0,
            branch: branch,
            base: base,
            head: json["head"]?.text ?? "",
            ahead: json["ahead"]?.int ?? 0,
            behind: json["behind"]?.int ?? 0,
            isCurrent: json["isCurrent"]?.bool ?? false,
            worktreePath: json["worktreePath"]?.text,
            pr: PRSummary(json: json["pr"])
        )
    }
}

/// Stacked branch status for a coding thread (`code.stackStatus` / `code.status.stack`).
public struct RemoteStackStatus: Sendable, Equatable, Hashable {
    public var stacked: Bool
    public var rootBase: String?
    public var currentBranch: String?
    public var layers: [RemoteStackLayer]

    public init(stacked: Bool, rootBase: String? = nil, currentBranch: String? = nil, layers: [RemoteStackLayer] = []) {
        self.stacked = stacked
        self.rootBase = rootBase
        self.currentBranch = currentBranch
        self.layers = layers
    }

    public init?(json: JSONValue?) {
        guard let json, !json.isNull, case .object = json else { return nil }
        let layers = (json["layers"]?.array ?? []).compactMap(RemoteStackLayer.init(json:))
        self.init(
            stacked: json["stacked"]?.bool ?? (layers.count > 1),
            rootBase: json["rootBase"]?.text,
            currentBranch: json["currentBranch"]?.text,
            layers: layers
        )
    }
}

/// Result of `code.stackRebase`.
public struct RemoteStackRebaseResult: Sendable, Equatable {
    public struct Conflict: Sendable, Equatable {
        public var branch: String
        public var onto: String
        public var files: [String]
        public var message: String
    }

    public var ok: Bool
    public var rebasedBranches: [String]
    public var conflict: Conflict?
    public var skipped: [String]

    public init(json: JSONValue) {
        ok = json["ok"]?.bool ?? false
        rebasedBranches = (json["rebased"]?.array ?? []).compactMap { $0["branch"]?.text }
        if let c = json["conflict"], !c.isNull, let branch = c["branch"]?.text {
            conflict = Conflict(branch: branch, onto: c["onto"]?.text ?? "",
                                files: (c["files"]?.array ?? []).compactMap(\.text),
                                message: c["message"]?.text ?? "Rebase conflict on \(branch).")
        }
        skipped = (json["skipped"]?.array ?? []).compactMap(\.text)
    }
}

/// Result of `code.stackMerge`.
public struct RemoteStackMergeResult: Sendable, Equatable {
    public var ok: Bool
    public var mergedBranches: [String]
    public var failedBranch: String?
    public var failedReason: String?
    public var remaining: [String]

    public init(json: JSONValue) {
        ok = json["ok"]?.bool ?? false
        mergedBranches = (json["merged"]?.array ?? []).compactMap { $0["branch"]?.text }
        failedBranch = json["failed"]?["branch"]?.text
        failedReason = json["failed"]?["reason"]?.text
        remaining = (json["remaining"]?.array ?? []).compactMap(\.text)
    }
}

/// Local branches in a repository (`code.branches`).
public struct RemoteBranchesResult: Sendable, Equatable {
    public var current: String?
    public var base: String?
    public var branches: [String]

    public init(current: String? = nil, base: String? = nil, branches: [String] = []) {
        self.current = current
        self.base = base
        self.branches = branches
    }

    public init(json: JSONValue) {
        current = json["current"]?.text
        base = json["base"]?.text
        branches = (json["branches"]?.array ?? []).compactMap(\.text)
    }
}

/// Result of recovering a missing worktree (`code.recoverWorktree`).
public struct RemoteWorktreeRecoveryResult: Sendable, Equatable {
    public var cwd: String
    public var branch: String?
    public var recreated: Bool

    public init(json: JSONValue) {
        cwd = json["cwd"]?.text ?? ""
        branch = json["branch"]?.text
        recreated = json["recreated"]?.bool ?? false
    }
}

/// Only SSH workspaces return a host object. These states carry no reliable checkout data.
private enum UnavailableSSHState: String {
    case connecting, disconnected, unreachable, failed
}

/// Where a coding chat's folder stands in git.
public struct RemoteCodeStatus: Sendable, Equatable {
    public var isRepository: Bool
    public var branch: String?
    /// The branch this one came from, when it isn't the default branch.
    public var base: String?
    /// Files that differ from the last commit, untracked ones included.
    public var dirty: Int
    /// Commits this branch has over its base.
    public var aheadOfBase: Int
    public var mobilePreviews: [RemoteDevelopmentPreview]
    public var pairedPreviews: [RemotePairedDevelopmentPreview]
    public var devServers: [RemoteDevServer]
    /// Linked Pull Request or Issue when present (`code.status.subject`, Mac 779+).
    public var subject: RemoteCodeSubject?
    /// Present ONLY when this branch belongs to a stacked PR chain (`code.status.stack`, Mac 779+).
    public var stack: RemoteStackStatus?
    /// True when the chat's worktree folder was deleted externally on disk.
    public var missingWorktree: Bool
    /// True when this session is running inside a dedicated git worktree (`code.status.worktree`).
    public var isWorktree: Bool
    /// The session's live working directory reported by `code.status.cwd`.
    public var cwd: String?
    /// The worktree root path reported by `code.status.worktreePath` / `worktreeRoot`, when present.
    public var worktreePath: String?
    public var worktreeCommandID: String?

    public init(isRepository: Bool, branch: String? = nil, base: String? = nil, dirty: Int = 0, aheadOfBase: Int = 0,
                mobilePreviews: [RemoteDevelopmentPreview] = [], pairedPreviews: [RemotePairedDevelopmentPreview] = [],
                devServers: [RemoteDevServer] = [], subject: RemoteCodeSubject? = nil,
                stack: RemoteStackStatus? = nil, missingWorktree: Bool = false,
                isWorktree: Bool = false, cwd: String? = nil, worktreePath: String? = nil) {
        self.isRepository = isRepository
        self.branch = branch
        self.base = base
        self.dirty = dirty
        self.aheadOfBase = aheadOfBase
        self.mobilePreviews = mobilePreviews
        self.pairedPreviews = pairedPreviews
        self.devServers = devServers
        self.subject = subject
        self.stack = stack
        self.missingWorktree = missingWorktree
        self.isWorktree = isWorktree
        self.cwd = cwd
        self.worktreePath = worktreePath
    }

    init(json: JSONValue) {
        isRepository = json["repo"]?.bool ?? false
        branch = json["branch"]?.string
        base = json["base"]?.string
        dirty = json["dirty"]?.int ?? 0
        aheadOfBase = json["aheadOfBase"]?.int ?? 0
        mobilePreviews = (json["mobilePreviews"]?.array ?? []).compactMap(RemoteDevelopmentPreview.init(json:))
        pairedPreviews = (json["pairedPreviews"]?.array ?? []).compactMap(RemotePairedDevelopmentPreview.init(json:))
        devServers = (json["devServers"]?.array ?? []).compactMap(RemoteDevServer.init(json:))
        subject = RemoteCodeSubject(json: json["subject"])
        let parsedStack = RemoteStackStatus(json: json["stack"])
        stack = parsedStack?.stacked == true ? parsedStack : nil
        missingWorktree = json["missingFolder"]?.bool == true || json["missingWorktree"]?.bool == true
        isWorktree = json["worktree"]?.bool == true
        cwd = json["cwd"]?.text
        worktreePath = json["worktreePath"]?.text ?? json["worktreeRoot"]?.text
        worktreeCommandID = json["worktreeCommandId"]?.text
    }
}

/// One file a chat's agent changed.
public struct RemoteChangedFile: Sendable, Hashable, Identifiable {
    public enum Status: String, Sendable { case added, modified, deleted, renamed }

    public var path: String
    public var status: Status
    /// The path a renamed file had.
    public var from: String?
    /// Lines added and removed; both nil for a binary file.
    public var added: Int?
    public var removed: Int?

    public var id: String { path }
    public var isBinary: Bool { added == nil && removed == nil }
    public var name: String { path.split(separator: "/").last.map(String.init) ?? path }
    /// The folder it's in, empty at the repository's root.
    public var folder: String { path.split(separator: "/").dropLast().joined(separator: "/") }

    public init(path: String, status: Status, from: String? = nil, added: Int? = nil, removed: Int? = nil) {
        self.path = path
        self.status = status
        self.from = from
        self.added = added
        self.removed = removed
    }

    init?(json: JSONValue) {
        guard let path = json["path"]?.string, !path.isEmpty else { return nil }
        self.path = path
        status = json["status"]?.string.flatMap(Status.init(rawValue:)) ?? .modified
        from = json["from"]?.string
        added = json["added"]?.int
        removed = json["removed"]?.int
    }
}

/// A set of changed files: the turn's, or the branch's against the branch it came from.
public struct RemoteChanges: Sendable, Equatable {
    public var files: [RemoteChangedFile]
    /// The branch compared with, for the branch's changes; nil on the default branch.
    public var base: String?

    public init(files: [RemoteChangedFile], base: String? = nil) {
        self.files = files
        self.base = base
    }
}

/// One changed file's patch.
public struct RemoteFileDiff: Sendable, Equatable {
    public enum Line: Sendable, Equatable {
        /// A hunk's place in the file, like "@@ -12,7 +12,9 @@".
        case hunk(String)
        case context(String)
        case added(String)
        case removed(String)
    }

    public var lines: [Line]
    public var isBinary: Bool
    /// The Mac cut the patch short (it sends 400,000 characters at most).
    public var isTruncated: Bool

    public init(lines: [Line], isBinary: Bool = false, isTruncated: Bool = false) {
        self.lines = lines
        self.isBinary = isBinary
        self.isTruncated = isTruncated
    }

    static let truncation = "… (diff truncated)"

    init(json: JSONValue) {
        self.init(patch: json["diff"]?.string ?? "", isBinary: json["binary"]?.bool ?? false)
    }

    /// Reconstructs unified diff text from parsed lines.
    public var unifiedPatch: String {
        lines.map { line in
            switch line {
            case .hunk(let header): header
            case .context(let text): " " + text
            case .added(let text): "+" + text
            case .removed(let text): "-" + text
            }
        }.joined(separator: "\n")
    }

    /// Extracts one zero-based hunk as a unified diff snippet ready for `code.stageHunk`.
    /// When `path` is provided, prepends standard `---` / `+++` file headers required by `git apply --cached`.
    public func hunkPatch(at hunkIndex: Int, path: String? = nil, status: RemoteChangedFile.Status = .modified,
                          previousPath: String? = nil) -> String? {
        guard hunkIndex >= 0 else { return nil }
        var currentHunk = -1
        var collected: [String] = []
        for line in lines {
            if case .hunk(let header) = line {
                currentHunk += 1
                if currentHunk > hunkIndex { break }
                if currentHunk == hunkIndex { collected.append(header) }
                continue
            }
            guard currentHunk == hunkIndex else { continue }
            switch line {
            case .context(let text): collected.append(" " + text)
            case .added(let text): collected.append("+" + text)
            case .removed(let text): collected.append("-" + text)
            case .hunk: break
            }
        }
        guard !collected.isEmpty else { return nil }
        if let path, !path.isEmpty {
            let oldHeader: String
            let newHeader: String
            switch status {
            case .added:
                oldHeader = "--- /dev/null"
                newHeader = "+++ b/\(path)"
            case .deleted:
                oldHeader = "--- a/\(path)"
                newHeader = "+++ /dev/null"
            case .renamed:
                oldHeader = "--- a/\(previousPath ?? path)"
                newHeader = "+++ b/\(path)"
            case .modified:
                oldHeader = "--- a/\(path)"
                newHeader = "+++ b/\(path)"
            }
            collected.insert(contentsOf: [oldHeader, newHeader], at: 0)
        }
        return collected.joined(separator: "\n") + "\n"
    }

    /// Reads a unified git patch, leaving out its file headers: the screen already names the file.
    public init(patch: String, isBinary: Bool = false) {
        var lines: [Line] = []
        var inHunk = false
        var truncated = false
        for line in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            if line == Self.truncation {
                truncated = true
            } else if line.hasPrefix("@@") {
                inHunk = true
                lines.append(.hunk(String(line)))
            } else if !inHunk || line.hasPrefix("\\") {
                // "diff --git", "index", "---" and "+++" before the first hunk, and "\ No newline at end of file".
                continue
            } else if line.hasPrefix("+") {
                lines.append(.added(String(line.dropFirst())))
            } else if line.hasPrefix("-") {
                lines.append(.removed(String(line.dropFirst())))
            } else {
                lines.append(.context(String(line.dropFirst())))
            }
        }
        // The patch ends with a newline, which isn't a line of the file.
        if case .context("")? = lines.last { lines.removeLast() }
        self.init(lines: lines, isBinary: isBinary, isTruncated: truncated)
    }
}

public extension RemoteFeature {
    /// What reaches the phone through the account's cloud service (push), which a Mac paired with this device only
    /// doesn't use: the Mac refuses those procedures for such a pairing, so the phone doesn't offer them for it.
    static let throughAccount: Set<RemoteFeature> = [.previewReadyAlerts, .liveActivityStage, .concurrentLiveActivities]
}

public extension RemoteControl {
    /// What this Mac offers beyond the base protocol. A Mac from before it could say answers with none.
    func features(host: String, retrying: Bool = true) async throws -> Set<RemoteFeature> {
        do {
            let offered = try Self.features(fromStatus: try await call("remoteControl.status", host: host, retrying: retrying))
            return Self.isLocalHost(host) ? offered.subtracting(RemoteFeature.throughAccount) : offered
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return []
        }
    }

    internal static func features(fromStatus status: JSONValue) throws -> Set<RemoteFeature> {
        guard status.object != nil else { throw invalidCatalog }
        let capabilities = status["capabilities"]
        if let capabilities, !capabilities.isNull, capabilities.object == nil { throw invalidCatalog }
        let advertised = capabilities?["features"]
        if let advertised, advertised.array?.allSatisfy({ $0.string != nil }) != true { throw invalidCatalog }
        var features = Set((advertised?.array ?? []).compactMap { $0.string.flatMap(RemoteFeature.init(rawValue:)) })
        if (capabilities?["protocolVersion"]?.int ?? 0) < 1 { features.remove(.taskStartRequestID) }
        return features
    }

    func codeStatus(of session: String, host: String, includeMobilePreviews: Bool = false, previewOnly: Bool = false,
                    worktreeCommandID: String? = nil) async throws -> RemoteCodeStatus {
        var input: [String: JSONValue] = ["sessionId": .string(session)]
        if includeMobilePreviews || previewOnly { input["mobilePreviews"] = true }
        if previewOnly { input["previewOnly"] = true }
        if let worktreeCommandID { input["worktreeCommandId"] = .string(worktreeCommandID) }
        let result = try await call("code.status", host: host, input: .object(input))
        // Keep normal status reads available offline. A first prompt needs a live
        // checkout to verify its receipt, so let the outbox retry when SSH returns.
        if worktreeCommandID != nil, let state = result["host"]?["state"]?.string,
           UnavailableSSHState(rawValue: state) != nil {
            throw RemoteError(code: "SERVICE_UNAVAILABLE", status: 503, message: "The SSH workspace is temporarily unavailable.")
        }
        return RemoteCodeStatus(json: result)
    }

    func approvePlan(of session: String, host: String, replyAt: Date, prompt: String, id: UUID) async throws -> Bool {
        let result = try await call("models.providerCliSetPlan", host: host, input: [
            "sessionId": .string(session), "on": false,
            "build": ["id": .string(id.uuidString), "replyAt": .number((replyAt.timeIntervalSince1970 * 1000).rounded()), "prompt": .string(prompt)],
        ])
        guard result["accepted"]?.bool == true, let on = result["on"]?.bool else {
            throw RemoteError(code: "UNSUPPORTED", message: "Update Aux on your Mac to build this plan from here.")
        }
        return on
    }

    /// What the chat's latest turn changed, or everything since the last commit when the turn kept no checkpoint.
    func turnChanges(of session: String, host: String) async throws -> RemoteChanges {
        let result = try await call("code.changes", host: host, input: ["sessionId": .string(session)])
        return RemoteChanges(files: (result["files"]?.array ?? []).compactMap(RemoteChangedFile.init(json:)))
    }

    /// Everything on the chat's branch that differs from the branch it came from, uncommitted changes included.
    func branchChanges(of session: String, host: String) async throws -> RemoteChanges {
        let result = try await call("code.compare", host: host, input: ["sessionId": .string(session)])
        return RemoteChanges(files: (result["files"]?.array ?? []).compactMap(RemoteChangedFile.init(json:)), base: result["base"]?.string)
    }

    /// One file's patch, asked for on its own: a sealed answer is a single frame, so many large files at once wouldn't fit.
    func diff(of file: RemoteChangedFile, againstBase: Bool, in session: String, host: String) async throws -> RemoteFileDiff {
        var input: [String: JSONValue] = ["sessionId": .string(session), "path": .string(file.path), "against": againstBase ? "base" : "turn"]
        if let from = file.from { input["previous"] = .string(from) }
        return RemoteFileDiff(json: try await call("code.fileDiff", host: host, input: .object(input)))
    }

    /// Stops a dev server the chat's agent started, as the desktop's Stop does, on a Mac that lists Stop on the channel
    /// it goes on. Stopping one that already ended is a no-op.
    func stopDevServer(_ server: RemoteDevServer, of session: String, host: String) async throws {
        _ = try await call("code.clearScript", host: host, input: ["sessionId": .string(session), "id": .string(server.id)], requiring: .devServerStop)
    }

    func planMode(of session: String, host: String) async throws -> Bool {
        try await call("models.providerCliPlan", host: host, input: ["sessionId": .string(session)])["on"]?.bool ?? false
    }

    /// Switches plan mode on a chat that's open. → whether it's on now.
    func setPlanMode(_ on: Bool, of session: String, host: String) async throws -> Bool {
        try await call("models.providerCliSetPlan", host: host, input: ["sessionId": .string(session), "on": .bool(on)])["on"]?.bool ?? on
    }

    /// Reads the linked PR or Issue for a coding chat (`code.subject`). Returns nil on older Macs.
    func codeSubject(of session: String, host: String) async throws -> RemoteCodeSubject? {
        do {
            let result = try await call("code.subject", host: host, input: ["sessionId": .string(session)])
            return RemoteCodeSubject(json: result["subject"])
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Lists local branches for a coding chat's repository (`code.branches`).
    func codeBranches(of session: String, host: String) async throws -> RemoteBranchesResult {
        RemoteBranchesResult(json: try await call("code.branches", host: host, input: ["sessionId": .string(session)]))
    }

    /// Reads stacked branch status (`code.stackStatus`). Returns nil on older Macs or unstacked repos.
    func codeStackStatus(of session: String, host: String) async throws -> RemoteStackStatus? {
        do {
            let parsed = RemoteStackStatus(json: try await call("code.stackStatus", host: host, input: ["sessionId": .string(session)]))
            return parsed?.stacked == true ? parsed : nil
        } catch let error as RemoteError where error.isUnsupported || error.code == "NOT_FOUND" {
            return nil
        }
    }

    /// Rebases all child branches in a stack cleanly (`code.stackRebase`).
    func codeStackRebase(of session: String, host: String) async throws -> RemoteStackRebaseResult {
        RemoteStackRebaseResult(json: try await call("code.stackRebase", host: host, input: [
            "sessionId": .string(session), "commandId": .string(UUID().uuidString),
        ]))
    }

    /// Merges a PR stack bottom-up (`code.stackMerge`).
    func codeStackMerge(of session: String, method: String = "squash", upToBranch: String? = nil, host: String) async throws -> RemoteStackMergeResult {
        var input: [String: JSONValue] = [
            "sessionId": .string(session), "method": .string(method), "commandId": .string(UUID().uuidString),
        ]
        if let upToBranch { input["upToBranch"] = .string(upToBranch) }
        return RemoteStackMergeResult(json: try await call("code.stackMerge", host: host, input: .object(input)))
    }

    /// Recovers a chat whose worktree folder was deleted externally (`code.recoverWorktree`).
    func recoverWorktree(of session: String, mode: String = "recreate", branch: String? = nil, cwd: String? = nil, host: String) async throws -> RemoteWorktreeRecoveryResult {
        var input: [String: JSONValue] = [
            "sessionId": .string(session), "mode": .string(mode), "commandId": .string(UUID().uuidString),
        ]
        if let branch { input["branch"] = .string(branch) }
        if let cwd { input["cwd"] = .string(cwd) }
        return RemoteWorktreeRecoveryResult(json: try await call("code.recoverWorktree", host: host, input: .object(input)))
    }
}
