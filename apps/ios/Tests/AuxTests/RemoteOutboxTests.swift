import AuxRemote
import Foundation
import Synchronization
import Testing
@testable import Aux

@MainActor
struct RemoteOutboxTests {
    @Test func admissionDoesNotScrollToAnAlreadyDisplayedSend() async throws {
        let app = AppModel()
        app.remote.loadDemo("sample")
        let session = try #require(app.remote.session("s4"))
        let host = try #require(app.remote.host)
        let account = try #require(app.remote.account)
        await app.agent.openRemote(session)
        #expect(app.agent.pendingSend == nil)

        app.agent.send("Check the release notes")
        #expect(app.agent.pendingSend != nil)
        app.agent.pendingSend = nil
        let prompt = OutboxPrompt(id: UUID(), account: account, host: host.id, hostName: host.name,
                                  session: session.id, newChat: nil, text: "Check the release notes", date: .now, files: [])
        await app.agent.outboxAdmitted(prompt, session: session)
        #expect(app.agent.pendingSend == nil)

        app.agent.send("One more question")
        await app.agent.openRemote(session)
        #expect(app.agent.pendingSend == nil)
    }

    @Test func queuedMessageAndFileSurviveRelaunchWithTheOriginalAccountAndMac() throws {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: root) }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let source = root.appending(path: "details.md")
        let contents = Data("# Checkout on iPhone\n".utf8)
        try contents.write(to: source)
        let file = try AttachmentFile.attachment(for: source)
        let directory = root.appending(path: "Outbox")
        let queue = RemoteOutbox(directory: directory)
        #expect(queue.storageProblem == nil)
        let mac = RemoteHost(id: "chosen-mac", deviceName: "Build Mac", online: false)
        let original = try queue.enqueue(text: "Read the bug report", attachments: [file], account: "user-a", host: mac,
                                         session: nil, newChat: .init(projectID: "web-project", access: .auto))
        // The Files picker goes away and the phone can delete its original temporary copy.
        try FileManager.default.removeItem(at: source)
        let reopened = RemoteOutbox(directory: directory)
        #expect(reopened.storageProblem == nil)
        #expect(reopened.forAccount("user-b").isEmpty)
        #expect(reopened.forAccount(nil).isEmpty)
        let restored = try #require(reopened.forAccount("user-a").first)
        #expect(restored == original)
        #expect(restored.host == "chosen-mac")
        #expect(restored.session == RemoteControl.sessionID(for: restored.id.uuidString))
        #expect(restored.newChat?.projectID == "web-project")
        let attachment = try #require(restored.files.first)
        #expect(try Data(contentsOf: reopened.file(attachment, of: restored)) == contents)
        try reopened.remove(restored.id)
        #expect(RemoteOutbox(directory: directory).forAccount("user-a").isEmpty)
    }

    @Test func anOfflineMacDoesNotResolveToAnotherOnlineMac() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }
        let mac = RemoteHost(id: "offline", deviceName: "Build Mac", online: false)
        let other = RemoteHost(id: "online", deviceName: "Other Mac")
        let queue = RemoteOutbox(directory: directory)
        let pending = try queue.enqueue(text: "Do this", attachments: [], account: "acct", host: mac, session: "existing", newChat: nil)
        await queue.flush(account: "acct", hosts: [mac, other], client: RemoteControl(store: MemoryRemoteCredentialStore())) { _, _ in
            Issue.record("The outbox should never send to the other Mac")
        }
        await queue.waitForActiveDeliveries()
        #expect(queue.forAccount("acct") == [pending])
    }

    @Test func onlyTheFirstTextPromptCanUseOneRequestForAChat() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let mac = RemoteHost(id: "chosen-mac", deviceName: "Build Mac")
        let queue = RemoteOutbox(directory: directory)
        let choice = RemoteStore.NewChat(projectID: "web", access: .auto)
        let first = try queue.enqueue(text: "Start", attachments: [], account: "u1", host: mac, session: nil, newChat: choice)
        let second = try queue.enqueue(text: "Follow up", attachments: [], account: "u1", host: mac, session: first.session, newChat: choice)
        #expect(first.firstSend == .eligible)
        #expect(second.firstSend == nil)
        #expect(first.session == second.session)
        #expect(first.session == RemoteControl.sessionID(for: first.id.uuidString))
        #expect(RemoteOutbox(directory: directory).forAccount("u1") == [first, second])
    }

    @Test func aBrokenSealedStreamKeepsTheSentMessageRecoverable() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = RemoteOutbox(directory: directory)
        let mac = RemoteHost(id: "mac", deviceName: "Mac")
        let session = RemoteSession(id: "chat", title: "Fix navigation")
        let item = try queue.enqueue(text: "Try this", attachments: [], account: "acct", host: mac, session: session.id, newChat: nil)
        let socket = RemoteChatSocket(transport: BrokenChatSocket())
        await queue.flush(account: "acct", hosts: [mac], client: signedInClient(), liveChat: { _ in
            .init(session: session, socket: socket, isBusy: false)
        }) { _, _ in
            Issue.record("A lost connection did not acknowledge the prompt")
        }
        await queue.waitForActiveDeliveries()
        let restored = try #require(RemoteOutbox(directory: directory).forAccount("acct").first)
        #expect(restored.id == item.id)
        #expect(socket.isClosed)
        #expect(restored.submitted)
        #expect(restored.problem == nil)
        #expect(throws: RemoteError.self) { try queue.remove(item.id) }
    }

    @Test func anIdleMacAdmitsWithoutReopeningAChatThatMissedItsEndFrame() async throws {
        let directory = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let server = try FixtureServer { path, _ in
            #expect(path == "/remote/hosts/mac/trpc/sessions.get")
            return .init(type: "application/json", body: Data(#"{"result":{"id":"chat","status":"idle","title":"Chat"}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let queue = RemoteOutbox(directory: directory)
        let item = try queue.enqueue(text: "Next", attachments: [], account: "acct", host: mac, session: "chat", newChat: nil)
        let socket = RemoteChatSocket(transport: LaneSocket(acknowledges: true))
        let reader = Task { for try await _ in socket.frames {} }
        defer { reader.cancel() }
        var stale = RemoteSession(id: "chat", title: "Chat")
        stale.status = .running
        var received: [UUID] = []
        await queue.flush(account: "acct", hosts: [mac], client: signedInClient(relay: server.base), liveChat: { _ in
            .init(session: stale, socket: socket, isBusy: true)
        }) { sent, session in
            #expect(session.status == .idle)
            received.append(sent.id)
        }
        await queue.waitForActiveDeliveries()
        #expect(received == [item.id])
        #expect(queue.prompts.isEmpty)
        #expect(!socket.isClosed)
    }

    @Test func aBusyChatDefersAnotherAttemptWithoutBlockingOtherChats() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = RemoteOutbox(directory: directory)
        let mac = RemoteHost(id: "mac", deviceName: "Mac")
        let server = try FixtureServer { _, _ in
            .init(type: "application/json", body: Data(#"{"result":{"id":"busy","status":"running","title":"Busy"}}"#.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let client = signedInClient(relay: server.base)
        for chat in ["busy", "idle"] {
            try queue.enqueue(text: "Try this", attachments: [], account: "acct", host: mac, session: chat, newChat: nil)
        }
        var attempted: [String] = []
        var busy = true
        func flush() async {
            await queue.flush(account: "acct", hosts: [mac], client: client, liveChat: { item in
                attempted.append(item.session)
                return .init(session: .init(id: item.session, title: nil), socket: RemoteChatSocket(transport: BrokenChatSocket()), isBusy: busy && item.session == "busy")
            }) { _, _ in
                Issue.record("Neither prompt is acknowledged")
            }
            await queue.waitForActiveDeliveries()
        }
        await flush()
        await flush()
        #expect(attempted == ["busy", "idle", "idle"])
        #expect(queue.forAccount("acct").map(\.submitted) == [false, true])
        busy = false
        queue.chatSettled("busy", host: mac.id, account: "acct")
        await flush()
        #expect(attempted == ["busy", "idle", "idle", "busy", "busy"])
        #expect(queue.forAccount("acct").map(\.submitted) == [true, true])
    }

    @Test func oneMacsWaitingDeliveryDoesNotBlockAnotherMac() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let queue = RemoteOutbox(directory: directory)
        let slowMac = RemoteHost(id: "slow-mac", deviceName: "Slow Mac")
        let fastMac = RemoteHost(id: "fast-mac", deviceName: "Fast Mac")
        let slow = try queue.enqueue(text: "Wait here", attachments: [], account: "acct", host: slowMac, session: "slow-chat", newChat: nil)
        let fast = try queue.enqueue(text: "Send now", attachments: [], account: "acct", host: fastMac, session: "fast-chat", newChat: nil)
        let slowSocket = RemoteChatSocket(transport: LaneSocket(acknowledges: false))
        let fastSocket = RemoteChatSocket(transport: LaneSocket(acknowledges: true))
        let readers = [slowSocket, fastSocket].map { socket in
            Task { for try await _ in socket.frames {} }
        }
        defer { readers.forEach { $0.cancel() } }
        var admitted: [UUID] = []
        await queue.flush(account: "acct", hosts: [slowMac, fastMac], client: signedInClient(), liveChat: { item in
            let socket = item.host == slowMac.id ? slowSocket : fastSocket
            return .init(session: .init(id: item.session, title: nil), socket: socket, isBusy: false)
        }) { item, _ in
            admitted.append(item.id)
        }
        let deadline = ContinuousClock.now + .seconds(2)
        while !admitted.contains(fast.id), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(5))
        }
        #expect(admitted == [fast.id])
        #expect(queue.prompts.contains(where: { $0.id == slow.id }))
        #expect(queue.sending.contains(slow.id))
        try queue.remove(slow.id, allowingSubmitted: true)
    }

    private func signedInClient(relay: URL? = nil) -> RemoteControl {
        let credentials = RemoteCredentials(user: .init(id: "acct", email: "test@example.com"), accessToken: "test",
                                            refreshToken: "test", expiresAt: .now.addingTimeInterval(3600))
        if let relay {
            return RemoteControl(endpoints: .init(api: relay, relay: relay), store: MemoryRemoteCredentialStore(credentials),
                                 pairStore: RemotePairStore(service: "aux.outbox.test.\(UUID().uuidString)"), sleep: { _ in })
        }
        return RemoteControl(store: MemoryRemoteCredentialStore(credentials))
    }
}

private final class LaneSocket: RemoteSocketTransport {
    private struct State {
        var ready = true
        var sent: [String] = []
        var acknowledged = false
    }
    private let acknowledges: Bool
    private let state = Mutex(State())

    init(acknowledges: Bool) { self.acknowledges = acknowledges }

    func receive() async throws -> String {
        while true {
            let next: String? = state.withLock { current in
                if current.ready {
                    current.ready = false
                    return #"{"op":"ready"}"#
                }
                guard acknowledges, !current.acknowledged, let sent = current.sent.last,
                      let data = sent.data(using: .utf8),
                      let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let id = object["commandId"] as? String else { return nil }
                current.acknowledged = true
                return #"{"op":"ack","commandId":"\#(id)"}"#
            }
            if let next { return next }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    func send(_ text: String) async throws {
        state.withLock { $0.sent.append(text) }
    }

    func close() {}
}

private struct BrokenChatSocket: RemoteSocketTransport {
    func receive() async throws -> String { throw RemoteSealError.unavailable }
    func send(_ text: String) async throws { throw RemoteSealError.unavailable }
    func close() {}
}

@MainActor
extension RemoteOutboxTests {
    private var mac: RemoteHost { RemoteHost(id: "mac", deviceName: "Mac", online: true) }
    private var account: String { "test-account" }

    @Test func transportFailureRetriesWithBackoffAndCanWakeForAReconnectedMac() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder), now = Date(timeIntervalSince1970: 1_800_000_000)
        let item = try outbox.enqueue(text: "Retry this", attachments: [], account: account, host: mac, session: "chat", newChat: nil)
        outbox.record(RemoteSealError.unavailable, for: item, now: now)
        #expect(outbox.prompts.first?.problem == nil)
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now.addingTimeInterval(10))
        outbox.record(RemoteSealError.unconfirmedPairing, for: item, now: now.addingTimeInterval(10))
        #expect(outbox.prompts.first?.problem == nil)
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now.addingTimeInterval(30))
        outbox.hostRecovered(mac.id)
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now)
    }

    @Test func anAccountChangeDuringDeliveryLeavesThePromptForLater() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder), now = Date.now
        let item = try outbox.enqueue(text: "Keep this", attachments: [], account: account, host: mac, session: "chat", newChat: nil)
        await outbox.flush(account: account, hosts: [mac], client: RemoteControl(store: MemoryRemoteCredentialStore())) { _, _ in
            Issue.record("A different account cannot send this prompt")
        }
        await outbox.waitForActiveDeliveries()
        #expect(outbox.prompts == [item])
        #expect(try #require(outbox.nextAttempt(account: account, hosts: [mac], now: now)) >= now.addingTimeInterval(10))
    }

    @Test func aBusyChatSleepsUntilItSettlesAndDoesNotBlockAnotherChat() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder), now = Date.now
        let item = try outbox.enqueue(text: "Continue", attachments: [], account: account, host: mac, session: "busy", newChat: nil)
        let refusal = RemoteError(code: "PROMPT_REFUSED", message: "The chat is already running; steer it or queue the message.")
        outbox.record(refusal, for: item, now: now)
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now.addingTimeInterval(15))
        outbox.record(refusal, for: item, now: now.addingTimeInterval(15))
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now.addingTimeInterval(45))
        let other = try outbox.enqueue(text: "Send now", attachments: [], account: account, host: mac, session: "other", newChat: nil)
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now)
        try outbox.remove(other.id)
        let resumed = Task { await outbox.waitForDelivery(account: account, hosts: [mac]) }
        await Task.yield()
        outbox.chatSettled("busy", host: mac.id, account: account)
        await resumed.value
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now)
    }

    @Test func aHeldHeadPreservesOrderAndAnOlderTransientFailureRecoversOnLaunch() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder)
        var old = try outbox.enqueue(text: "First", attachments: [], account: account, host: mac, session: "chat", newChat: nil)
        _ = try outbox.enqueue(text: "Second", attachments: [], account: account, host: mac, session: "chat", newChat: nil)
        outbox.record(RemoteError(code: "PROMPT_REFUSED", message: "This chat is archived."), for: old)
        #expect(!outbox.hasReachablePrompts(account: account, hosts: [mac]))
        old.problem = RemoteSealError.unavailable.errorDescription
        old.submitted = true
        let record = folder.appending(path: old.id.uuidString).appending(path: "prompt.json")
        try JSONEncoder().encode(old).write(to: record, options: .atomic)
        let reopened = RemoteOutbox(directory: folder)
        #expect(reopened.hasReachablePrompts(account: account, hosts: [mac]))
        #expect(reopened.prompts.first?.submitted == true)
        #expect(try JSONDecoder().decode(OutboxPrompt.self, from: Data(contentsOf: record)).problem == nil)
    }

    @Test func transientTransportErrorsStayRetryableAndSelfHealOnLaunch() throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder), now = Date(timeIntervalSince1970: 1_800_000_000)
        var item = try outbox.enqueue(text: "Send when reachable", attachments: [], account: account, host: mac, session: "chat", newChat: nil)
        #expect(!outbox.isDeferred(item.id))

        let transientErrors: [any Error] = [
            RemoteError(code: "STREAM_SILENT", message: "Your Mac stopped answering. Reconnecting."),
            RemoteError.localUnreachable,
            RemoteError(code: "SERVICE_UNAVAILABLE", status: 503, message: "Temporarily unavailable."),
            POSIXError(.ECONNRESET),
            RemoteError(code: "CONFLICT", message: "This message is already being sent."),
        ]
        for error in transientErrors {
            outbox.record(error, for: item, now: now)
            #expect(outbox.prompts.first?.problem == nil)
            #expect(outbox.isDeferred(item.id))
            #expect(outbox.hasReachablePrompts(account: account, hosts: [mac]))
        }

        // Foreground resume clears stale transport backoffs on online hosts immediately.
        outbox.recoverOnlineHosts([mac])
        #expect(!outbox.isDeferred(item.id))
        #expect(outbox.nextAttempt(account: account, hosts: [mac], now: now) == now)

        // Previously persisted transient problems from older builds self-heal on launch.
        item.problem = "Your Mac stopped answering. Reconnecting."
        let record = folder.appending(path: item.id.uuidString).appending(path: "prompt.json")
        try JSONEncoder().encode(item).write(to: record, options: .atomic)
        let reopened = RemoteOutbox(directory: folder)
        #expect(reopened.prompts.first?.problem == nil)
        #expect(reopened.hasReachablePrompts(account: account, hosts: [mac]))
    }

    @Test func brokenLiveSocketClosesImmediatelyAndChatRecoveredClearsRetryBackoff() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder)
        var wakes = 0
        outbox.onWake = { wakes += 1 }
        let item = try outbox.enqueue(text: "Hello Mac", attachments: [], account: "acct", host: mac, session: "chat", newChat: nil)
        #expect(wakes == 1)

        let transport = ClosingBrokenSocket()
        let socket = RemoteChatSocket(transport: transport)
        await outbox.flush(account: "acct", hosts: [mac], client: signedInClient(), liveChat: { _ in
            .init(session: RemoteSession(id: "chat", title: "Chat"), socket: socket, isBusy: false)
        }) { _, _ in
            Issue.record("Broken live socket should not acknowledge")
        }
        await outbox.waitForActiveDeliveries()
        #expect(transport.closedCount >= 1)
        #expect(outbox.isDeferred(item.id))
        #expect(outbox.prompts.first?.problem == nil)

        let wakesBefore = wakes
        outbox.chatRecovered("chat", host: mac.id, account: "acct", settled: true)
        #expect(!outbox.isDeferred(item.id))
        #expect(wakes > wakesBefore)
    }

    @Test func staleRunningRecordSelfHealsAndOutboxBannerDistinguishesNormalSendFromQueuedOrFailed() async throws {
        let app = AppModel()
        app.remote.loadDemo("ready")
        let host = try #require(app.remote.host)
        let account = try #require(app.remote.account)
        let base = Date.now
        var stale = try #require(app.remote.session("s4"))
        stale.status = .running
        stale.updatedAt = base
        await app.agent.openRemote(stale)
        #expect(app.agent.isRunning)

        // When the Mac's event stream reports the chat settled with a newer timestamp, AgentStore clears stale running status immediately.
        var settled = stale
        settled.status = .idle
        settled.suspension = nil
        settled.updatedAt = base.addingTimeInterval(5)
        app.agent.remoteRecordArrived(settled, host: host.id)
        #expect(!app.agent.isRunning)

        // Outbox banner distinguishes a normal online send (no fake "Queued" banner), deferred/multi queue, and permanent failure.
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder)
        let queued = try outbox.enqueue(text: "Check status", attachments: [], account: account, host: host, session: stale.id, newChat: nil)
        #expect(!outbox.isDeferred(queued.id))
        outbox.record(RemoteError(code: "PROMPT_REFUSED", message: "This chat is archived."), for: queued)
        #expect(outbox.prompts.first?.problem == "This chat is archived.")
        #expect(!outbox.isDeferred(queued.id))

        // Demo mode exposes outboxBanner cleanly for queued & failed prompts in an open chat.
        try app.remote.loadOutboxDemo()
        let s1 = try #require(app.remote.session("s1"))
        await app.agent.openRemote(s1)
        #expect(app.agent.outboxBanner == .queued(1))
        if let first = app.agent.pendingOutbox.first {
            app.remote.outbox.record(RemoteError(code: "PROMPT_REFUSED", message: "This chat is archived."), for: first)
            #expect(app.agent.outboxBanner == .failed(1))
        }
    }

    @Test func sequentialPromptsDeliverWithoutStallingAcrossBackToBackEnqueues() async throws {
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder)
        let mac = RemoteHost(id: "mac", deviceName: "Mac")
        let session = RemoteSession(id: "chat", title: "Chat")
        let client = signedInClient()

        var wakes = 0
        outbox.onWake = { wakes += 1 }
        let socket = RemoteChatSocket(transport: MultiAckSocket())
        let reader = Task { for try await _ in socket.frames {} }
        defer { reader.cancel() }

        var admitted: [UUID] = []
        let first = try outbox.enqueue(text: "First", attachments: [], account: "acct", host: mac, session: session.id, newChat: nil)
        await outbox.flush(account: "acct", hosts: [mac], client: client, liveChat: { _ in
            .init(session: session, socket: socket, isBusy: false)
        }) { item, _ in
            admitted.append(item.id)
        }
        await outbox.waitForActiveDeliveries()
        #expect(admitted == [first.id])
        #expect(outbox.prompts.isEmpty)

        // Immediately enqueueing a second prompt fires onWake again and delivers cleanly without hanging.
        let wakesBeforeSecond = wakes
        let second = try outbox.enqueue(text: "Second", attachments: [], account: "acct", host: mac, session: session.id, newChat: nil)
        #expect(wakes > wakesBeforeSecond)
        await outbox.flush(account: "acct", hosts: [mac], client: client, liveChat: { _ in
            .init(session: session, socket: socket, isBusy: false)
        }) { item, _ in
            admitted.append(item.id)
        }
        await outbox.waitForActiveDeliveries()
        #expect(admitted == [first.id, second.id])
        #expect(outbox.prompts.isEmpty)
    }

    @Test func onDeviceStaleRunningWithoutActiveTaskSendsImmediatelyInsteadOfQueueing() {
        let app = AppModel()
        app.agent.newChat(target: .phone)
        app.agent.isRunning = true
        // With no active run task, sending must clear stale isRunning and send immediately (never falsely queue).
        app.agent.send("Hello on-device")
        #expect(app.agent.queuedPrompt == nil)
        #expect(app.agent.messages.contains { $0.role == .user && $0.text == "Hello on-device" })
    }

    @Test func signInWakesPersistedOutboxPromptsWhenHostsLandBeforeUser() async throws {
        let account = "acct-\(UUID().uuidString.lowercased())"
        let hostID = "mac-\(UUID().uuidString.lowercased())"
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }

        let persistedMac = RemoteHost(id: hostID, deviceName: "MacBook", online: true)
        let outbox = RemoteOutbox(directory: folder)
        let persisted = try outbox.enqueue(text: "Deliver after sign-in", attachments: [], account: account,
                                           host: persistedMac, session: "chat-1", newChat: nil)
        #expect(!outbox.isDeferred(persisted.id))

        let server = try FixtureServer { path, _ in
            let json: String
            switch path {
            case "/auth/device-code/start":
                json = #"{"deviceCode":"dc-1","userCode":"ABCD-1234","expiresIn":600,"interval":1}"#
            case "/auth/device-code/poll":
                json = #"{"status":"approved","accessToken":"tok","refreshToken":"ref","expiresIn":3600,"user":{"id":"\#(account)","email":"signin@example.test"}}"#
            case "/remote/hosts":
                json = #"{"hosts":[{"id":"\#(hostID)","deviceName":"MacBook","online":true,"remoteControlEnabled":true}]}"#
            default:
                json = #"{"result":[]}"#
            }
            return .init(type: "application/json", body: Data(json.utf8))
        }
        try await server.start()
        defer { server.stop() }

        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base),
                                   store: MemoryRemoteCredentialStore(nil),
                                   pairStore: RemotePairStore(service: "org.example.aux.outbox-signin.\(account)"),
                                   sleep: { _ in })
        let store = RemoteStore(client: client, outbox: outbox)
        let priorSelection = store.selectedHostID
        defer {
            store.cancelSignIn()
            store.setForeground(false)
            store.selectedHostID = priorSelection
            store.suspendCatalog()
        }

        store.setForeground(true)
        #expect(!store.hasReachableOutbox)

        store.beginSignIn(email: "signin@example.test")
        let deadline = ContinuousClock.now + .seconds(3)
        // `beginSignIn` assigns `hosts` before `user`; `user.didSet` must wake the outbox so delivery is attempted immediately.
        while !outbox.isDeferred(persisted.id), ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(store.user?.id == account)
        #expect(outbox.isDeferred(persisted.id))
        #expect(outbox.prompts.first?.problem == nil)
    }

    @Test func remoteRecordArrivedRejectsStaleSettledRecordAndResumeMacQueueGuardsDemoAndOffline() async throws {
        let app = AppModel()
        app.remote.loadDemo("ready")
        let host = try #require(app.remote.host)
        let base = Date.now.addingTimeInterval(-60)
        var running = try #require(app.remote.session("s4"))
        running.status = .running
        running.updatedAt = base
        await app.agent.openRemote(running)
        #expect(app.agent.isRunning)

        // Older settled event than current session updatedAt must not clobber the active turn.
        var older = running
        older.status = .idle
        older.updatedAt = base.addingTimeInterval(-5)
        app.agent.remoteRecordArrived(older, host: host.id)
        #expect(app.agent.isRunning)

        // Strictly newer settled event heals status AND updates remoteSession.updatedAt.
        var newer = running
        newer.status = .idle
        newer.updatedAt = Date.now.addingTimeInterval(5)
        app.agent.remoteRecordArrived(newer, host: host.id)
        #expect(!app.agent.isRunning)
        #expect(app.agent.remoteSession?.updatedAt == newer.updatedAt)

        // resumeMacQueue must never wedge demo or offline chats into isRunning = true.
        app.agent.resumeMacQueue()
        #expect(!app.agent.isRunning)

        app.remote.loadDemo("offline")
        let offlineSession = try #require(app.remote.session("s4"))
        await app.agent.openRemote(offlineSession)
        app.agent.resumeMacQueue()
        #expect(!app.agent.isRunning)
    }

    @Test func worktreeSetupUsesDeterministicCommandIDStrictMatchingAndPersistsPreparedState() throws {
        let id = UUID()
        #expect(RemoteOutbox.worktreeCommandID(for: id) == "worktree-setup:\(id.uuidString)")

        let commandID = RemoteOutbox.worktreeCommandID(for: id)
        var exact = RemoteCodeStatus(
            isRepository: true,
            branch: "feat/audit-i2",
            base: "main",
            isWorktree: true,
            cwd: "/Users/dev/repo/.worktrees/feat-audit-i2/subdir",
            worktreePath: "/Users/dev/repo/.worktrees/feat-audit-i2"
        )
        #expect(!RemoteOutbox.worktreeMatches(status: exact, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))
        exact.worktreeCommandID = commandID
        #expect(RemoteOutbox.worktreeMatches(status: exact, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))
        #expect(RemoteOutbox.worktreeMatches(status: exact, expectedBranch: "feat/audit-i2", expectedBase: nil, commandID: commandID))

        #expect(!RemoteOutbox.worktreeMatches(status: exact, expectedBranch: "feat/audit-i2", expectedBase: "main",
                                              commandID: commandID, expectedPath: "/Users/dev/repo/.worktrees/different"))

        // Must reject unrelated same-named branch in a non-worktree checkout, different base, missing cwd, or cwd outside worktree.
        var notWorktree = exact
        notWorktree.isWorktree = false
        #expect(!RemoteOutbox.worktreeMatches(status: notWorktree, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))

        var wrongBase = exact
        wrongBase.base = "develop"
        #expect(!RemoteOutbox.worktreeMatches(status: wrongBase, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))

        var wrongBranch = exact
        wrongBranch.branch = "feat/other"
        #expect(!RemoteOutbox.worktreeMatches(status: wrongBranch, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))

        var outsideCwd = exact
        outsideCwd.cwd = "/Users/dev/repo"
        #expect(!RemoteOutbox.worktreeMatches(status: outsideCwd, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))

        var missingCwd = exact
        missingCwd.cwd = nil
        #expect(!RemoteOutbox.worktreeMatches(status: missingCwd, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))

        var missingWorktree = exact
        missingWorktree.missingWorktree = true
        #expect(!RemoteOutbox.worktreeMatches(status: missingWorktree, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))

        var unverified = exact
        unverified.worktreePath = nil
        #expect(!RemoteOutbox.worktreeMatches(status: unverified, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))
        unverified = exact
        unverified.cwd = "/Users/dev/repo/.worktrees/feat-audit-i2/../other"
        #expect(!RemoteOutbox.worktreeMatches(status: unverified, expectedBranch: "feat/audit-i2", expectedBase: "main", commandID: commandID))
        unverified = exact
        unverified.worktreeCommandID = "worktree-setup:other"
        #expect(!RemoteOutbox.worktreeMatches(status: unverified, expectedBranch: "feat/audit-i2", expectedBase: "main",
                                             commandID: RemoteOutbox.worktreeCommandID(for: id)))

        // Persisted OutboxPrompt preserves worktreePrepared and confirmed worktree metadata across relaunch.
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let outbox = RemoteOutbox(directory: folder)
        var prompt = try outbox.enqueue(
            text: "Fix worktree setup",
            attachments: [],
            account: account,
            host: mac,
            session: nil,
            newChat: .init(projectID: "p1", access: .auto, worktreeBranch: "feat/audit-i2", worktreeBase: "main")
        )
        #expect(!prompt.isWorktreePrepared)
        prompt.worktreePrepared = true
        prompt.confirmedWorktreeBranch = "feat/audit-i2"
        prompt.confirmedWorktreeCommandID = RemoteOutbox.worktreeCommandID(for: prompt.id)
        prompt.confirmedWorktreeBase = "main"
        prompt.confirmedWorktreePath = "/Users/dev/repo/.worktrees/feat-audit-i2"
        let record = folder.appending(path: prompt.id.uuidString).appending(path: "prompt.json")
        try JSONEncoder().encode(prompt).write(to: record, options: .atomic)
        let reopened = RemoteOutbox(directory: folder)
        let restored = try #require(reopened.forAccount(account).first)
        #expect(restored.isWorktreePrepared)
        #expect(restored.confirmedWorktreeBranch == "feat/audit-i2")
        #expect(restored.confirmedWorktreeBase == "main")
        #expect(restored.confirmedWorktreeCommandID == RemoteOutbox.worktreeCommandID(for: restored.id))
        #expect(restored.confirmedWorktreePath == "/Users/dev/repo/.worktrees/feat-audit-i2")
    }
}

private final class MultiAckSocket: RemoteSocketTransport {
    private struct State {
        var ready = true
        var pendingIDs: [String] = []
    }
    private let state = Mutex(State())

    func receive() async throws -> String {
        while true {
            let next: String? = state.withLock { current in
                if current.ready {
                    current.ready = false
                    return #"{"op":"ready"}"#
                }
                guard !current.pendingIDs.isEmpty else { return nil }
                let id = current.pendingIDs.removeFirst()
                return #"{"op":"ack","commandId":"\#(id)"}"#
            }
            if let next { return next }
            try await Task.sleep(for: .milliseconds(2))
        }
    }

    func send(_ text: String) async throws {
        guard let data = text.data(using: .utf8),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let id = object["commandId"] as? String else { return }
        state.withLock { $0.pendingIDs.append(id) }
    }

    func close() {}
}

private final class ClosingBrokenSocket: RemoteSocketTransport {
    private let closes = Mutex(0)
    var closedCount: Int { closes.withLock { $0 } }
    func receive() async throws -> String { throw URLError(.networkConnectionLost) }
    func send(_ text: String) async throws { throw URLError(.networkConnectionLost) }
    func close() { closes.withLock { $0 += 1 } }
}
