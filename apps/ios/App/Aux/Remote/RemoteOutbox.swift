import AuxRemote
import Foundation

struct OutboxPrompt: Codable, Identifiable, Equatable, Sendable {
    enum FirstSend: String, Codable, Sendable { case eligible, oneRequest }

    struct File: Codable, Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let mimeType: String
        var uploaded: RemoteAttachment?
    }

    let id: UUID
    let account: String
    let host: String
    let hostName: String
    let session: String
    var chatTitle: String? = nil
    let newChat: RemoteStore.NewChat?
    let text: String
    let date: Date
    var files: [File]
    var firstSend: FirstSend?
    var submitted = false
    var problem: String?
    /// Persisted once worktree setup (`code.branch`) is confirmed so retries never re-run worktree creation.
    var worktreePrepared: Bool? = nil
    var confirmedWorktreeBranch: String? = nil
    var confirmedWorktreeBase: String? = nil
    var confirmedWorktreePath: String? = nil
    /// Only Macs with a durable setup receipt return a worktree path in code.branch.
    var confirmedWorktreeCommandID: String? = nil

    var isWorktreePrepared: Bool { worktreePrepared == true }
}

@MainActor
@Observable
final class RemoteOutbox {
    struct LiveChat {
        let session: RemoteSession
        let socket: RemoteChatSocket
        let isBusy: Bool
    }

    private struct Retry {
        enum Reason: Equatable { case busy, unavailable }
        let reason: Reason
        let attempts: Int
        let at: Date
    }

    private struct Chat: Hashable {
        let host: String
        let session: String
    }

    private struct Pause {
        let id = UUID()
        let task: Task<Void, Never>
    }

    let directory: URL
    private(set) var prompts: [OutboxPrompt] = []
    private(set) var storageProblem: String?
    private(set) var sending: Set<UUID> = []
    /// Prompts currently waiting on a retry backoff timer (busy Mac or transient transport failure).
    private(set) var deferred: Set<UUID> = []
    @ObservationIgnored var onWake: (() -> Void)?
    @ObservationIgnored private var deliveries: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var retries: [UUID: Retry] = [:]
    @ObservationIgnored private var pause: Pause?

    init(directory: URL = URL.applicationSupportDirectory.appending(path: "Mac Outbox")) {
        self.directory = directory
        do {
            let entries = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            prompts = try entries.filter { UUID(uuidString: $0.lastPathComponent) != nil }
                .compactMap { folder in
                    let record = folder.appending(path: "prompt.json")
                    guard FileManager.default.fileExists(atPath: record.path(percentEncoded: false)) else { return nil }
                    return try JSONDecoder().decode(OutboxPrompt.self, from: Data(contentsOf: record))
                }
                .sorted { $0.date < $1.date }
            // Older versions saved transport failures as permanent refusals; self-heal on launch.
            let recoverableProblems = Set([
                RemoteSealError.unavailable.errorDescription,
                RemoteError.localUnreachable.localizedDescription,
                RemoteError.network.localizedDescription,
                "Your Mac stopped answering. Reconnecting.",
            ].compactMap { $0 })
            for var item in prompts where item.problem.map({ recoverableProblems.contains($0) }) == true {
                item.problem = nil
                try? revise(item)
            }
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            // There is no outbox until the first send.
        } catch {
            storageProblem = error.localizedDescription
        }
    }

    func isDeferred(_ id: UUID) -> Bool {
        deferred.contains(id)
    }

    func forAccount(_ account: String?) -> [OutboxPrompt] {
        prompts.filter { $0.account == account }
    }

    @discardableResult
    func enqueue(text: String, attachments: [PendingAttachment], account: String, host: RemoteHost,
                 session: String?, chatTitle: String? = nil, newChat: RemoteStore.NewChat?) throws -> OutboxPrompt {
        if let storageProblem {
            throw RemoteError(code: "OUTBOX_STORAGE", message: storageProblem)
        }
        let id = UUID()
        let item = OutboxPrompt(id: id, account: account, host: host.id, hostName: host.name,
                                session: session ?? RemoteControl.sessionID(for: id.uuidString), chatTitle: chatTitle, newChat: newChat,
                                text: text, date: .now,
                                files: attachments.map { .init(id: $0.id, name: $0.name, mimeType: $0.mimeType) },
                                firstSend: session == nil && newChat != nil && newChat?.wantsWorktree != true && attachments.isEmpty ? .eligible : nil)
        let folder = folder(for: id)
        var local = directory
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true,
                                                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
        do {
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try local.setResourceValues(values)
            for file in attachments { try FileManager.default.copyItem(at: file.file, to: folder.appending(path: file.id)) }
            try persist(item)
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
        prompts.append(item)
        wakeDelivery()
        return item
    }

    func remove(_ id: UUID, allowingSubmitted: Bool = false) throws {
        guard let item = prompts.first(where: { $0.id == id }) else { return }
        guard !item.submitted || allowingSubmitted else {
            throw RemoteError(code: "OUTBOX_SUBMITTED", message: "Your Mac may have received this message. Open the outbox to check its status.")
        }
        if sending.contains(id) { deliveries[id]?.cancel() }
        try finish(item)
    }

    func retry(_ id: UUID) throws {
        guard var item = prompts.first(where: { $0.id == id }), !sending.contains(id) else { return }
        item.problem = nil
        try revise(item)
        retries[id] = nil
        deferred.remove(id)
        wakeDelivery()
    }

    func chatSettled(_ session: String, host: String, account: String?) {
        let available = prompts.filter { $0.session == session && $0.host == host && $0.account == account && retries[$0.id]?.reason == .busy }
        for item in available {
            retries[item.id] = nil
            deferred.remove(item.id)
        }
        if !available.isEmpty { wakeDelivery() }
    }

    /// The chat's live socket just reconnected: clear transport backoffs for this chat (and busy backoffs too when idle).
    func chatRecovered(_ session: String, host: String, account: String?, settled: Bool) {
        let available = prompts.filter { item in
            guard item.session == session, item.host == host, item.account == account, let reason = retries[item.id]?.reason else { return false }
            return reason == .unavailable || (settled && reason == .busy)
        }
        for item in available {
            retries[item.id] = nil
            deferred.remove(item.id)
        }
        if !available.isEmpty { wakeDelivery() }
    }

    func hostsChanged(from previous: [RemoteHost], to current: [RemoteHost]) {
        let previouslyOnline = Set(previous.lazy.filter { $0.state == .online }.map(\.id))
        for host in current where host.state == .online && !previouslyOnline.contains(host.id) { hostRecovered(host.id) }
        wakeDelivery()
    }

    func hostRecovered(_ host: String) {
        for item in prompts where item.host == host && retries[item.id]?.reason == .unavailable {
            retries[item.id] = nil
            deferred.remove(item.id)
        }
        wakeDelivery()
    }

    /// Returning to foreground clears stale transport backoffs on hosts that are online so sends don't wait on pre-background timers.
    func recoverOnlineHosts(_ hosts: [RemoteHost]) {
        let online = Set(hosts.lazy.filter { $0.state == .online }.map(\.id))
        for item in prompts where online.contains(item.host) && retries[item.id]?.reason == .unavailable {
            retries[item.id] = nil
            deferred.remove(item.id)
        }
        wakeDelivery()
    }

    func hasReachablePrompts(account: String?, hosts: [RemoteHost]) -> Bool {
        !reachableHeads(account: account, hosts: hosts).isEmpty
    }

    private func reachableHeads(account: String?, hosts: [RemoteHost]) -> [OutboxPrompt] {
        guard let account else { return [] }
        let online = Set(hosts.lazy.filter { $0.state == .online }.map(\.id))
        var chats = Set<Chat>()
        // A held message remains the head of its chat. It can't block another chat on a reachable Mac.
        return prompts.filter { $0.account == account && chats.insert(Chat(host: $0.host, session: $0.session)).inserted
            && online.contains($0.host) && $0.problem == nil }
    }

    func nextAttempt(account: String?, hosts: [RemoteHost], now: Date = .now) -> Date? {
        reachableHeads(account: account, hosts: hosts)
            .filter { !sending.contains($0.id) }
            .map { retries[$0.id]?.at ?? now }
            .min()
    }

    func waitForDelivery(account: String?, hosts: [RemoteHost]) async {
        let idleNext = nextAttempt(account: account, hosts: hosts)
        let delay: TimeInterval
        if let idleNext {
            delay = idleNext.timeIntervalSinceNow
        } else if !sending.isEmpty {
            delay = 10
        } else {
            return
        }
        guard delay > 0 else { return }
        let waiting = Pause(task: Task { _ = try? await Task.sleep(for: .seconds(delay)) })
        // The foreground task can be replaced while its previous attempt is unwinding cancellation.
        pause?.task.cancel()
        pause = waiting
        await withTaskCancellationHandler { await waiting.task.value } onCancel: { waiting.task.cancel() }
        if pause?.id == waiting.id { pause = nil }
    }

    /// Cancels all in-flight unstructured delivery tasks (on sign-out, backgrounding, or outbox loop stop).
    func cancelActiveDeliveries() {
        pause?.task.cancel()
        for task in deliveries.values { task.cancel() }
    }

    private func wakeDelivery() {
        pause?.task.cancel()
        onWake?()
    }

    private func deferDelivery(_ item: OutboxPrompt, reason: Retry.Reason, now: Date = .now) {
        let previous = retries[item.id]
        let attempts = previous?.reason == reason ? min((previous?.attempts ?? 0) + 1, 4) : 1
        let initial: TimeInterval = reason == .busy ? 15 : 10
        retries[item.id] = Retry(reason: reason, attempts: attempts, at: now.addingTimeInterval(min(initial * Double(1 << (attempts - 1)), 60)))
        deferred.insert(item.id)
    }

    func flush(account: String?, hosts: [RemoteHost], client: RemoteControl,
               liveChat: @escaping (OutboxPrompt) -> LiveChat? = { _ in nil },
               admitted: @escaping (OutboxPrompt, RemoteSession) -> Void) async {
        guard !Task.isCancelled else { return }
        for item in reachableHeads(account: account, hosts: hosts) {
            guard prompts.contains(where: { $0.id == item.id }), retries[item.id].map({ $0.at <= .now }) ?? true,
                  !sending.contains(item.id), deliveries[item.id] == nil else { continue }
            sending.insert(item.id)
            deliveries[item.id] = Task { [self] in
                defer {
                    sending.remove(item.id)
                    deliveries[item.id] = nil
                    wakeDelivery()
                }
                do {
                    let session = try await deliver(item, client: client, liveChat: liveChat)
                    guard let session, let completed = prompts.first(where: { $0.id == item.id }) else { return }
                    try finish(completed)
                    admitted(completed, session)
                } catch is CancellationError {
                    if Task.isCancelled { return }
                    if let latest = prompts.first(where: { $0.id == item.id }) { deferDelivery(latest, reason: .unavailable) }
                } catch {
                    guard let latest = prompts.first(where: { $0.id == item.id }) else { return }
                    record(error, for: latest)
                }
            }
        }
    }

    /// Test and shutdown support: every delivery already started has reached its terminal bookkeeping.
    func waitForActiveDeliveries() async {
        while !deliveries.isEmpty {
            for delivery in deliveries.values { await delivery.value }
            await Task.yield()
        }
    }

    func file(_ file: OutboxPrompt.File, of item: OutboxPrompt) -> URL {
        folder(for: item.id).appending(path: file.id)
    }

    private func deliver(_ initial: OutboxPrompt, client: RemoteControl, liveChat: (OutboxPrompt) -> LiveChat?) async throws -> RemoteSession? {
        var item = initial
        try await checkAccount(item, client: client)
        let followed = item.newChat == nil ? liveChat(item) : nil
        let features: Set<RemoteFeature> = if followed == nil { try await deliveryFeatures(item, client: client) } else { [] }
        if let firstSend = item.firstSend, let choice = item.newChat {
            if features.contains(.taskStartRequestID) {
                if firstSend == .eligible {
                    item.firstSend = .oneRequest
                    item.submitted = true
                    try revise(item)
                }
                try await checkAccount(item, client: client)
                return try await client.createAndPrompt(host: item.host, requestID: item.id.uuidString, text: item.text,
                                                        projectID: choice.projectID, model: choice.model, permissionMode: choice.access,
                                                        planMode: choice.planMode, at: item.date, features: features)
            }
            guard firstSend == .eligible else {
                throw RemoteError(code: "OUTBOX_UNSUPPORTED", message: "Update Aux on \(item.hostName) to check whether it received this message.")
            }
            item.firstSend = nil
            try revise(item)
        }
        var session: RemoteSession
        if let choice = item.newChat {
            do {
                session = try await client.session(item.session, host: item.host)
            } catch let error as RemoteError where error.code == "NOT_FOUND" {
                try await checkAccount(item, client: client)
                session = try await client.create(host: item.host, id: item.session, projectID: choice.projectID,
                                                  model: choice.model, permissionMode: choice.access)
            }
            if choice.planMode && !item.submitted && session.latestRunAt == nil && session.status != .running && session.status != .suspended {
                try await checkAccount(item, client: client)
                session.planMode = try await client.setPlanMode(true, of: session.id, host: item.host)
            }
            if choice.wantsWorktree && !item.submitted && !item.isWorktreePrepared {
                if session.status == .running || session.status == .suspended {
                    deferDelivery(item, reason: .busy)
                    return nil
                }
                try await checkAccount(item, client: client)
                let branch = RemoteStore.NewChat.worktreeBranchName(requested: choice.worktreeBranch, prompt: item.text, fallbackID: item.id.uuidString)
                let trimmedBase = choice.worktreeBase?.trimmingCharacters(in: .whitespacesAndNewlines)
                let expectedBase = (trimmedBase?.isEmpty == false) ? trimmedBase : nil
                let commandID = Self.worktreeCommandID(for: item.id)
                // The Mac deduplicates the command and recognizes its own durable checkout after
                // a restart. Only a lost or ambiguous reply needs an extra round trip for status.
                do {
                    // Another turn may already have used the chat. Reconcile an existing setup
                    // without moving that chat or silently sending to its current checkout.
                    guard session.latestRunAt == nil else {
                        throw RemoteError(code: "CONFLICT", message: "This chat already has a turn. Restore the checkout for \(branch) and retry your message.")
                    }
                    let result = try await client.gitBranch(session.id, name: branch, base: expectedBase, commandID: commandID, host: item.host)
                    item.confirmedWorktreeBranch = result["branch"]?.text ?? branch
                    item.confirmedWorktreeBase = result["base"]?.text ?? expectedBase
                    let path = result["worktreePath"]?.text
                    item.confirmedWorktreePath = path ?? result["cwd"]?.text
                    if path != nil { item.confirmedWorktreeCommandID = commandID }
                } catch {
                    try await checkAccount(item, client: client)
                    guard let status = try? await client.codeStatus(of: session.id, host: item.host, worktreeCommandID: commandID),
                          Self.worktreeMatches(status: status, expectedBranch: branch, expectedBase: expectedBase,
                                               commandID: commandID) else { throw error }
                    item.confirmedWorktreeBranch = status.branch
                    item.confirmedWorktreeBase = status.base
                    item.confirmedWorktreePath = status.worktreePath
                    item.confirmedWorktreeCommandID = commandID
                }
                item.worktreePrepared = true
                try revise(item)
            }
        } else if let followed, !followed.isBusy || item.submitted {
            session = followed.session
        } else {
            // A missed end frame can leave the visible chat busy until it is reopened.
            // Trust the current Mac record before postponing a first submission.
            session = try await client.session(item.session, host: item.host)
        }
        let useLiveStatus = followed?.isBusy == false
        guard item.submitted || useLiveStatus || (session.status != .running && session.status != .suspended) else {
            deferDelivery(item, reason: .busy)
            return nil
        }
        for index in item.files.indices where item.files[index].uploaded == nil {
            let attachment = item.files[index]
            try await checkAccount(item, client: client)
            guard let receiptID = UUID(uuidString: attachment.id) else { throw CocoaError(.fileReadCorruptFile) }
            item.files[index].uploaded = try await client.upload(file(attachment, of: item), name: attachment.name,
                                                                 mimeType: attachment.mimeType, to: item.session, host: item.host, receiptID: receiptID)
            try revise(item)
        }
        try await checkAccount(item, client: client)
        // The chat may have changed checkout during an upload or while delivery was paused.
        // Verify the old receipt without ever running setup a second time. Once submitted,
        // replay the same prompt ID so a lost admission reply can always be reconciled.
        if !item.submitted, initial.isWorktreePrepared || !item.files.isEmpty,
           let commandID = item.confirmedWorktreeCommandID, let branch = item.confirmedWorktreeBranch {
            let status = try await client.codeStatus(of: session.id, host: item.host, worktreeCommandID: commandID)
            guard Self.worktreeMatches(status: status, expectedBranch: branch, expectedBase: item.confirmedWorktreeBase,
                                       commandID: commandID, expectedPath: item.confirmedWorktreePath) else {
                throw RemoteError(code: "CONFLICT", message: "This chat’s worktree changed. Restore the checkout for \(branch) and retry your message.")
            }
            try await checkAccount(item, client: client)
        }
        let command = item
        let files = item.files.compactMap(\.uploaded)
        let beforeSend: @Sendable () async throws -> Void = {
            try await self.markSubmitted(command, client: client)
        }
        if let current = liveChat(item) {
            // Recheck if a new turn started, the socket changed or uploads took time.
            if !item.submitted, current.isBusy,
               followed?.isBusy != true || current.socket !== followed?.socket || !item.files.isEmpty
                || current.session.latestRunAt != followed?.session.latestRunAt {
                session = try await client.session(item.session, host: item.host)
                guard session.status != .running, session.status != .suspended else {
                    deferDelivery(item, reason: .busy)
                    return nil
                }
            }
            do {
                try await current.socket.admitLivePrompt(item.text, attachments: files, id: item.id.uuidString,
                                                        at: item.date, worktreeCommandID: item.confirmedWorktreeCommandID, beforeSend: beforeSend)
                return session
            } catch {
                guard !Task.isCancelled, Self.isBrokenLiveSocketError(error),
                      prompts.contains(where: { $0.id == item.id }) else { throw error }
                current.socket.close()
                // The original receipt may have been lost. Reuse its durable command ID
                // on a fresh connection so a committed turn cannot run twice.
                try await checkAccount(item, client: client)
            }
        }
        if followed != nil { _ = try await deliveryFeatures(item, client: client) }
        let socket = try await client.chatSocket(host: item.host, session: item.session)
        try await socket.admitPrompt(item.text, attachments: files, id: item.id.uuidString, at: item.date,
                                     worktreeCommandID: item.confirmedWorktreeCommandID, beforeSend: beforeSend)
        return session
    }

    private func deliveryFeatures(_ item: OutboxPrompt, client: RemoteControl) async throws -> Set<RemoteFeature> {
        guard try await client.pairedPrivateHost(item.host) != nil else { throw RemoteError.pairingRequired }
        let features = try await client.features(host: item.host)
        guard features.contains(.durableChatCommand) else {
            throw RemoteError(code: "OUTBOX_UNSUPPORTED", message: "Update Aux on \(item.hostName) to send messages from this outbox.")
        }
        if item.newChat?.planMode == true, !features.contains(.planMode) {
            throw RemoteError(code: "OUTBOX_UNSUPPORTED", message: "Update Aux on \(item.hostName) to start this chat in Plan mode.")
        }
        return features
    }

    private func checkAccount(_ item: OutboxPrompt, client: RemoteControl) async throws {
        try Task.checkCancellation()
        guard await client.account == item.account else { throw CancellationError() }
    }

    private func markSubmitted(_ item: OutboxPrompt, client: RemoteControl) async throws {
        try await checkAccount(item, client: client)
        guard !item.submitted else { return }
        var submitted = item
        submitted.submitted = true
        try revise(submitted)
    }

    func record(_ error: any Error, for item: OutboxPrompt, now: Date = .now) {
        let remote = error as? RemoteError
        if remote?.message == "The chat is already running."
            || remote?.message == "The chat is already running; steer it or queue the message." {
            deferDelivery(item, reason: .busy, now: now)
            return
        }
        if Self.isTransient(error) {
            deferDelivery(item, reason: .unavailable, now: now)
            return
        }
        var failed = item
        failed.problem = error.localizedDescription
        deferred.remove(item.id)
        do { try revise(failed) }
        catch { storageProblem = error.localizedDescription }
    }

    /// Deterministic per-prompt idempotency key for `code.branch` worktree setup.
    static func worktreeCommandID(for promptID: UUID) -> String {
        "worktree-setup:\(promptID.uuidString)"
    }

    /// True only when live `code.status` confirms the session is already inside the exact requested worktree.
    /// Never silently adopts an unrelated same-named branch, a non-worktree checkout, or a different base.
    static func worktreeMatches(status: RemoteCodeStatus, expectedBranch: String, expectedBase: String?,
                                commandID: String, expectedPath: String? = nil) -> Bool {
        guard status.isRepository, status.isWorktree, !status.missingWorktree,
              status.branch == expectedBranch,
              let cwd = status.cwd, let root = status.worktreePath,
              cwd.hasPrefix("/"), root.hasPrefix("/") else { return false }
        guard commandID == status.worktreeCommandID else { return false }
        if let expectedBase, !expectedBase.isEmpty, status.base != expectedBase { return false }
        // These are paths on the Mac. Normalize components without resolving against the phone's filesystem.
        let directory = URL(filePath: cwd).standardized.pathComponents
        let worktree = URL(filePath: root).standardized.pathComponents
        if let expectedPath, root != expectedPath { return false }
        return worktree.count > 1 && directory.starts(with: worktree)
    }

    private static let transientCodes: Set<String> = [
        "NETWORK", "RATE_LIMITED", "RELAY_UNAVAILABLE", "SERVICE_UNAVAILABLE",
        "HOST_OFFLINE", "HOST_DISABLED", "LOCAL_UNREACHABLE",
        "STREAM_OVERLOADED", "STREAM_SILENT", "EVENT_BUS",
    ]

    private static let transientStatuses: Set<Int> = [408, 429, 500, 502, 503, 504]

    private static func isTransient(_ error: any Error) -> Bool {
        if error is URLError || error is POSIXError || (error as? RemoteSealError) == .unavailable
            || (error as? RemoteSealError) == .unconfirmedPairing || RemoteControl.needsPairing(error) {
            return true
        }
        guard let remote = error as? RemoteError else { return false }
        if remote.mayHaveRun { return true }
        if let code = remote.code, transientCodes.contains(code) { return true }
        if let status = remote.status, transientStatuses.contains(status) { return true }
        if remote.code == "CONFLICT", remote.message == "This message is already being sent." { return true }
        return remote.message == "Prompt outcome is pending; reconnect and retry."
            || remote.message == "Prompt did not commit; reconnect and retry."
    }

    private static func isBrokenLiveSocketError(_ error: any Error) -> Bool {
        if error is URLError || error is POSIXError || error is CancellationError || (error as? RemoteSealError) == .unavailable { return true }
        guard let remote = error as? RemoteError else { return false }
        return remote.mayHaveRun || remote.code == "HOST_RPC_TIMEOUT" || remote.code == "STREAM_SILENT" || remote.code == "STREAM_OVERLOADED"
            || remote.code == "NETWORK" || remote.code == "LOCAL_UNREACHABLE"
    }

    private func folder(for id: UUID) -> URL {
        directory.appending(path: id.uuidString, directoryHint: .isDirectory)
    }

    private func revise(_ item: OutboxPrompt) throws {
        guard let index = prompts.firstIndex(where: { $0.id == item.id }) else { throw CancellationError() }
        try persist(item)
        prompts[index] = item
    }

    private func persist(_ item: OutboxPrompt) throws {
        try JSONEncoder().encode(item).write(to: folder(for: item.id).appending(path: "prompt.json"),
                                              options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private func finish(_ item: OutboxPrompt) throws {
        let folder = folder(for: item.id)
        // Removing the record commits this removal, even if cleaning up its local file copies is interrupted.
        try FileManager.default.removeItem(at: folder.appending(path: "prompt.json"))
        prompts.removeAll { $0.id == item.id }
        retries[item.id] = nil
        deferred.remove(item.id)
        try? FileManager.default.removeItem(at: folder)
        wakeDelivery()
    }
}
