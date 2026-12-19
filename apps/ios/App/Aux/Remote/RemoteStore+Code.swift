import AuxRemote
import Foundation

/// Which of a chat's changes to show.
enum CodeChangeScope: Hashable {
    /// The latest turn: since the checkpoint before the last message, or since the last commit when there's none.
    case latestTurn
    /// One turn, named by the user message that started it.
    case turn(String)
    /// Everything on the branch that differs from the branch it came from.
    case branch
}

/// A scope's changed files, and what the files are compared with.
struct CodeChangeList: Equatable {
    var files: [RemoteChangedFile]
    /// The branch compared with, for the branch's changes.
    var base: String?
    /// The turn the files were read for, when the Mac kept a checkpoint for it: its patches come in one answer.
    var checkpoint: String?
}

/// The phone's side of the Mac's code tools: every call goes to the paired Mac, or to the sample Mac's code.
extension RemoteStore {
    /// The Mac to ask.
    func codeHost() throws -> String {
        guard let id = host?.id else { throw RemoteError(code: "HOST_OFFLINE", message: "Your Mac isn’t reachable right now.") }
        return id
    }

    func checkpoints(of session: String) async throws -> [RemoteTurnCheckpoint] {
        if isDemo { return CodeSamples.checkpoints }
        return try await client.checkpoints(of: session, host: codeHost())
    }

    func changeList(of session: String, scope: CodeChangeScope, knownCheckpoints: [RemoteTurnCheckpoint]? = nil) async throws -> CodeChangeList {
        if isDemo { return CodeChangeList(files: CodeSamples.files(for: scope), base: "main", checkpoint: scope == .branch ? nil : "m3") }
        let host = try codeHost()
        switch scope {
        case .branch:
            let changes = try await client.branchChanges(of: session, host: host)
            return CodeChangeList(files: changes.files, base: changes.base)
        case .turn(let id):
            return CodeChangeList(files: try await client.turnDiff(of: session, from: id, host: host).files, checkpoint: id)
        case .latestTurn:
            let checkpoints: [RemoteTurnCheckpoint]
            if let knownCheckpoints {
                checkpoints = knownCheckpoints
            } else {
                checkpoints = try await client.checkpoints(of: session, host: host)
            }
            guard let latest = checkpoints.first else {
                return CodeChangeList(files: try await client.turnChanges(of: session, host: host).files)
            }
            return CodeChangeList(files: try await client.turnDiff(of: session, from: latest.messageID, host: host).files, checkpoint: latest.messageID)
        }
    }

    /// Streams file patches progressively so the top of the diff renders immediately instead of waiting on a single
    /// huge batch or binary/giant files. Binary files are skipped up front, small visible files go in a fast first
    /// wave, and remaining files stream in concurrent small batches.
    func patches(for list: CodeChangeList, of session: String, excluding existingPaths: Set<String> = [],
                 received: @MainActor ([String: RemoteFileDiff]) -> Void) async throws -> [String: String] {
        if isDemo {
            received(CodeSamples.patches.filter { path, _ in !existingPaths.contains(path) && list.files.contains { $0.path == path } })
            return [:]
        }
        let textFiles = list.files.filter { !$0.isBinary && !existingPaths.contains($0.path) }
        guard !textFiles.isEmpty else { return [:] }
        let host = try codeHost()
        let client = client
        let batches = Self.progressivePatchBatches(for: textFiles)

        if let checkpoint = list.checkpoint {
            return try await Self.streamPatchBatches(batches, maxConcurrent: 3, received: received) { batch in
                try await client.turnDiff(of: session, from: checkpoint, paths: batch, host: host).patches
            }
        }
        if list.base != nil, features.contains(.codeComparePaths) {
            return try await Self.streamPatchBatches(batches, maxConcurrent: 3, received: received) { batch in
                try await client.branchDiff(of: session, paths: batch, host: host).patches
            }
        }
        let againstBase = list.base != nil
        let files = Dictionary(textFiles.map { ($0.path, $0) }, uniquingKeysWith: { first, _ in first })
        return try await Self.streamPatchBatches(textFiles.map { [$0.path] }, maxConcurrent: 6, priorityWave: false, received: received) { batch in
            guard let path = batch.first, let file = files[path] else { return [:] }
            return [path: try await client.diff(of: file, againstBase: againstBase, in: session, host: host)]
        }
    }

    /// Splits changed text files into progressive batches: a tiny priority wave first for fast first paint,
    /// isolating very large files (>1,500 changed lines) into their own batches so they never stall small files.
    static func progressivePatchBatches(for files: [RemoteChangedFile]) -> [[String]] {
        let largeThreshold = 1_500
        var small: [String] = []
        var large: [String] = []
        for file in files {
            let churn = (file.added ?? 0) + (file.removed ?? 0)
            if churn >= largeThreshold {
                large.append(file.path)
            } else {
                small.append(file.path)
            }
        }
        var batches: [[String]] = []
        if !small.isEmpty {
            let firstWave = Array(small.prefix(3))
            batches.append(firstWave)
            let rest = Array(small.dropFirst(3))
            batches.append(contentsOf: rest.chunked(into: 6))
        }
        for path in large {
            batches.append([path])
        }
        return batches
    }

    static func streamPatchBatches(
        _ batches: [[String]],
        maxConcurrent: Int,
        priorityWave: Bool = true,
        received: @MainActor ([String: RemoteFileDiff]) -> Void,
        fetch: @escaping @Sendable ([String]) async throws -> [String: RemoteFileDiff]
    ) async throws -> [String: String] {
        typealias Batch = (paths: [String], patches: [String: RemoteFileDiff], error: String?)
        @Sendable func read(_ paths: [String]) async throws -> Batch {
            try Task.checkCancellation()
            do {
                let result = try await fetch(paths)
                return (paths, result.filter { paths.contains($0.key) }, nil)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                return (paths, [:], error.localizedDescription)
            }
        }
        var failures: [String: String] = [:]
        func publish(_ batch: Batch) throws {
            try Task.checkCancellation()
            if !batch.patches.isEmpty { received(batch.patches) }
            for path in batch.paths where batch.patches[path] == nil {
                failures[path] = batch.error ?? "Your Mac didn’t return this file’s changes."
            }
        }
        var pending = batches.makeIterator()
        if priorityWave, let first = pending.next() { try publish(await read(first)) }
        try await withThrowingTaskGroup(of: Batch.self) { group in
            func enqueue() -> Bool {
                guard let batch = pending.next() else { return false }
                group.addTask { try await read(batch) }
                return true
            }
            for _ in 0..<maxConcurrent where enqueue() {}
            while let batch = try await group.next() {
                try publish(batch)
                _ = enqueue()
            }
        }
        return failures
    }

    /// How many files a turn changed and by how much, for a turn's summary in the chat.
    func turnSummary(of session: String, turn: String) async throws -> [RemoteChangedFile] {
        if isDemo { return CodeSamples.files(for: .turn(turn)) }
        return try await client.turnDiff(of: session, from: turn, host: codeHost()).files
    }

    func commitPreview(of session: String) async throws -> RemoteCommitPreview {
        if isDemo { return CodeSamples.commitPreview }
        return try await client.commitPreview(of: session, host: codeHost())
    }

    func suggestCommitMessage(of session: String, paths: [String]?, revision: String) async throws -> String {
        if isDemo { return CodeSamples.suggestedCommitMessage }
        return try await client.suggestCommitMessage(session, paths: paths, revision: revision, host: codeHost())
    }

    func suggestCommitMessage(of session: String, scope: RemoteCommitScope, revision: String) async throws -> String {
        if isDemo { return CodeSamples.suggestedCommitMessage }
        return try await client.suggestCommitMessage(session, scope: scope, revision: revision, host: codeHost())
    }

    func commit(_ session: String, paths: [String]?, revision: String, message: String, then followUp: RemoteCommitFollowUp) async throws -> JSONValue {
        if isDemo { return ["commit": "3f9c2e1a7b", "url": followUp == .pullRequest ? "https://github.com/example/field-notes/pull/413" : .null] }
        return try await client.commit(session, paths: paths, revision: revision, message: message, then: followUp, host: codeHost())
    }

    func commit(_ session: String, scope: RemoteCommitScope, revision: String, message: String, then followUp: RemoteCommitFollowUp) async throws -> JSONValue {
        if isDemo { return ["commit": "3f9c2e1a7b", "url": followUp == .pullRequest ? "https://github.com/example/field-notes/pull/413" : .null] }
        return try await client.commit(session, scope: scope, revision: revision, message: message, then: followUp, host: codeHost())
    }

    func stageHunk(in session: String, path: String, action: RemoteHunkStageAction,
                   patch: String? = nil, hunkIndex: Int? = nil, lineRange: ClosedRange<Int>? = nil) async throws -> RemoteHunkStageResult {
        if isDemo {
            let staged = action == .stage
            return RemoteHunkStageResult(ok: true, path: path, action: action, staged: staged, stagedFiles: staged ? [path] : [])
        }
        return try await client.stageHunk(in: session, path: path, action: action, patch: patch, hunkIndex: hunkIndex, lineRange: lineRange, host: codeHost())
    }

    func stagedFiles(of session: String) async throws -> RemoteStagedFilesResult? {
        if isDemo { return CodeSamples.stagedFiles }
        return try await client.stagedFiles(of: session, host: codeHost())
    }

    func prChecks(of session: String, number: Int? = nil) async throws -> RemotePRChecksResult? {
        if isDemo { return CodeSamples.prChecks }
        return try await client.prChecks(of: session, number: number, host: codeHost())
    }

    func prCheckLog(of session: String, number: Int? = nil, check: String? = nil, runID: String? = nil, jobID: String? = nil) async throws -> RemotePRCheckLog {
        if isDemo { return CodeSamples.prCheckLog(for: check) }
        return try await client.prCheckLog(of: session, number: number, check: check, runID: runID, jobID: jobID, host: codeHost())
    }

    func codeConflicts(of session: String, worktree: String? = nil) async throws -> RemoteConflictsResult? {
        if isDemo { return CodeSamples.conflicts }
        return try await client.codeConflicts(of: session, worktree: worktree, host: codeHost())
    }

    func contextDiff(of session: String, scope: String = "unstaged", paths: [String]? = nil) async throws -> RemoteContextDiff {
        if isDemo { return CodeSamples.contextDiff(scope: scope) }
        return try await client.contextDiff(of: session, scope: scope, paths: paths, host: codeHost())
    }

    func contextCommits(of session: String, limit: Int = 15, query: String? = nil, sha: String? = nil) async throws -> RemoteContextCommits {
        if isDemo { return CodeSamples.contextCommits }
        return try await client.contextCommits(of: session, limit: limit, query: query, sha: sha, host: codeHost())
    }

    func contextConsole(of session: String) async throws -> RemoteContextConsole {
        if isDemo { return CodeSamples.contextConsole }
        return try await client.contextConsole(of: session, host: codeHost())
    }

    func contextNetwork(of session: String, failedOnly: Bool = false) async throws -> RemoteContextNetwork {
        if isDemo { return CodeSamples.contextNetwork }
        return try await client.contextNetwork(of: session, failedOnly: failedOnly, host: codeHost())
    }

    // MARK: Files

    /// Whether the Mac reads a Project's repository without a chat, for Files on a Project's page.
    var browsesProjectFiles: Bool { isDemo || features.contains(.codeProjectFiles) }

    func repositoryFiles(in scope: RemoteRepositoryScope) async throws -> (paths: [String], truncated: Bool) {
        if isDemo { return (CodeSamples.repositoryFiles, false) }
        if case .project = scope, !browsesProjectFiles {
            throw RemoteError(code: "UNSUPPORTED", message: "Update Aux on your Mac to browse a Project’s files from here.")
        }
        return try await client.repositoryFiles(in: scope, host: codeHost())
    }

    func searchFiles(in scope: RemoteRepositoryScope, query: String) async throws -> RemoteFileSearch {
        if isDemo {
            if query.hasPrefix("@") {
                let term = String(query.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                let matched = term.isEmpty ? CodeSamples.symbols : CodeSamples.symbols.filter {
                    $0.name.lowercased().contains(term) || $0.path.lowercased().contains(term)
                }
                return RemoteFileSearch(paths: [], symbols: matched, total: matched.count, line: nil)
            }
            let needle = query.split(separator: ":").first.map { $0.lowercased() } ?? ""
            let paths = CodeSamples.repositoryFiles.filter { $0.lowercased().contains(needle) }
            return RemoteFileSearch(paths: paths, total: paths.count, line: query.split(separator: ":").last.flatMap { Int($0) })
        }
        return try await client.searchFiles(in: scope, query: query, host: codeHost())
    }

    func sourceFile(_ path: String, in scope: RemoteRepositoryScope) async throws -> RemoteSourceFile {
        if isDemo { return CodeSamples.sourceFile(path) }
        return try await client.sourceFile(path, in: scope, host: codeHost())
    }

    // MARK: GitHub

    func gitHubInbox() async throws -> RemoteGitHubInboxConfig {
        if isDemo { return CodeSamples.inboxConfig }
        return try await client.gitHubInbox(host: codeHost())
    }

    func setGitHubInbox(view: RemoteGitHubInboxView? = nil, projectIDs: [String]? = nil) async throws -> RemoteGitHubInboxConfig {
        if isDemo {
            var config = CodeSamples.inboxConfig
            if let view { config.view = view }
            if let projectIDs { config.chosen = projectIDs }
            return config
        }
        return try await client.setGitHubInbox(view: view, projectIDs: projectIDs, host: codeHost())
    }

    func gitHubInboxItems(_ view: RemoteGitHubInboxView, more: (projectID: String, cursor: String, scope: String)? = nil) async throws -> [RemoteGitHubInboxProject] {
        if isDemo { return more == nil ? CodeSamples.inbox(view) : [] }
        return try await client.gitHubInboxItems(view, more: more, host: codeHost())
    }

    func reviewSnapshot(of session: String, number: Int, path: String? = nil) async throws -> RemoteReviewSnapshot {
        if isDemo { return CodeSamples.review(path: path) }
        return try await client.reviewSnapshot(of: session, number: number, path: path, host: codeHost())
    }

    func saveReview(of session: String, revision: RemotePullRequestRevision, draftID: String?, verdict: RemoteReviewVerdict,
                    body: String, notes: [RemoteReviewNote]) async throws -> RemoteReviewDraft {
        if isDemo { return RemoteReviewDraft(id: draftID ?? UUID().uuidString, revision: revision, verdict: verdict, body: body, notes: notes) }
        return try await client.saveReview(of: session, revision: revision, draftID: draftID, verdict: verdict, body: body, notes: notes, host: codeHost())
    }

    func submitReview(of session: String, number: Int, draftID: String) async throws -> URL? {
        if isDemo { return URL(string: "https://github.com/example/field-notes/pull/\(number)") }
        return try await client.submitReview(of: session, number: number, draftID: draftID, host: codeHost())
    }

    func discardReview(of session: String, number: Int, draftID: String) async throws {
        if isDemo { return }
        try await client.discardReview(of: session, number: number, draftID: draftID, host: codeHost())
    }

    func reviewActivity(of session: String, number: Int) async throws -> RemoteReviewActivity {
        if isDemo { return CodeSamples.reviewActivity }
        return try await client.reviewActivity(of: session, number: number, host: codeHost())
    }

    func reviewOperation(_ operation: RemoteReviewOperation, of session: String, revision: RemotePullRequestRevision) async throws {
        if isDemo { return }
        try await client.reviewOperation(operation, of: session, revision: revision, host: codeHost())
    }

    // MARK: Other tools

    /// A Project uses the live state of sessions in its folder. Model Usage uses the Mac's
    /// combined catalog; older Macs can still supply their separate chat and tool lists.
    func nativeSessions(in project: RemoteProject?) async throws -> (sessions: [RemoteNativeSession], scanning: Bool)? {
        if isDemo {
            if let project {
                let paths = Set(CodeSamples.nativeFolders.filter { $0.projectID == project.id }.map(\.path))
                return (CodeSamples.nativeSessions(folder: nil).filter { paths.contains($0.folder) }, false)
            }
            return (localCatalog(chats: sessions, tools: CodeSamples.nativeSessions(folder: nil)), false)
        }
        let host = try codeHost()
        if project == nil, let catalog = try await client.localSessions(host: host) { return catalog }
        let scan = try await client.nativeFolders(host: host)
        let folders: [String?]
        if let project {
            guard let scan else { return nil }
            folders = scan.folders.filter { $0.projectID == project.id || $0.path == project.workspacePath }.map(\.key)
        } else {
            folders = scan == nil ? [] : [nil]
        }
        var tools: [RemoteNativeSession] = []
        var seen = Set<String>()
        for folder in folders {
            var cursor: String?
            var cursors = Set<String>()
            repeat {
                try Task.checkCancellation()
                guard let page = try await client.nativeSessions(folder: folder, cursor: cursor, limit: 200, host: host) else { return nil }
                tools += page.sessions.filter { seen.insert($0.key).inserted }
                cursor = page.cursor
                if let cursor, !cursors.insert(cursor).inserted {
                    throw RemoteError(code: "INVALID_CURSOR", message: "Your Mac repeated a page of sessions. Refresh to try again.")
                }
            } while cursor != nil
        }
        if project == nil {
            let chats = try await client.allSessions(host: host, archived: .include)
            guard self.host?.id == host else { throw CancellationError() }
            return (localCatalog(chats: chats, tools: tools), scan?.scanning ?? false)
        }
        return (tools.sorted(by: SessionListOrder.newest.precedes), scan?.scanning ?? false)
    }

    func localCatalog(chats: [RemoteSession], tools: [RemoteNativeSession]) -> [RemoteNativeSession] {
        var seen = Set<String>()
        let aux = chats.compactMap { chat -> RemoteNativeSession? in
            guard seen.insert(chat.id).inserted, !chat.ephemeral, !chat.incognito else { return nil }
            return RemoteNativeSession(key: chat.id, tool: "aux", title: chat.displayTitle, folder: project(chat.projectID)?.name ?? "",
                                       lastActive: chat.lastActivity, turns: 0, model: chat.model?.modelId,
                                       state: .inAux, chatID: chat.id)
        }
        return aux + tools.filter { !seen.contains($0.chatID ?? "") }
    }

    func continueNativeSessions(_ keys: [String], mode: RemoteContinueMode) async throws -> RemoteContinueResult {
        if isDemo {
            let chats = CodeSamples.nativeSessions(folder: nil).filter { keys.contains($0.key) }
                .map { RemoteContinueResult.Chat(key: $0.key, chatID: $0.chatID ?? "s1", title: $0.title) }
            return RemoteContinueResult(chats: chats)
        }
        return try await client.continueNativeSessions(keys, mode: mode, host: codeHost())
    }
}

private extension Array {
    func chunked(into size: Int) -> [[Element]] {
        stride(from: 0, to: count, by: size).map { Array(self[$0..<Swift.min($0 + size, count)]) }
    }
}

enum SessionListOrder: String, CaseIterable {
    case newest = "Most Recent"
    case oldest = "Oldest First"
    case title = "Title"
    case turns = "Most Turns"
    case tokens = "Most Tokens"

    func precedes(_ lhs: RemoteNativeSession, _ rhs: RemoteNativeSession) -> Bool {
        switch self {
        case .title:
            let order = lhs.title.localizedStandardCompare(rhs.title)
            if order != .orderedSame { return order == .orderedAscending }
        case .turns where lhs.turns != rhs.turns:
            return lhs.turns > rhs.turns
        case .tokens where lhs.tokens != rhs.tokens:
            return (lhs.tokens ?? -1) > (rhs.tokens ?? -1)
        case .oldest where lhs.lastActive != rhs.lastActive:
            if lhs.lastActive == .distantPast || rhs.lastActive == .distantPast { return rhs.lastActive == .distantPast }
            return lhs.lastActive < rhs.lastActive
        default: break
        }
        return lhs.lastActive == rhs.lastActive ? lhs.id < rhs.id : lhs.lastActive > rhs.lastActive
    }
}

struct SessionListFilter: Equatable {
    var source: String?
    var query = ""
    var order = SessionListOrder.newest

    func matching(_ sessions: [RemoteNativeSession]) -> [RemoteNativeSession] {
        let term = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return sessions.filter { row in
            guard source == nil || row.tool == source else { return false }
            if term.isEmpty { return true }
            let fields = [row.title, row.folder, row.branch, row.model, row.tool, RemoteNativeSession.toolName(row.tool)]
            return fields.contains { $0?.localizedStandardContains(term) == true }
        }.sorted(by: order.precedes)
    }
}
