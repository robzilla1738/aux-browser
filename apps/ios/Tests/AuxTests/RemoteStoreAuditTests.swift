import AuxRemote
import CryptoKit
import Foundation
import Synchronization
import Testing
@testable import Aux

@MainActor
struct RemoteStoreAuditTests {
    @Test func switchedMacOrAccountDiscardsDelayedUpdateSuccessAndError() async throws {
        let account = UUID().uuidString.lowercased()
        let first = "\(account)-first", second = "\(account)-second"
        let server = try FixtureServer { path, _ in
            let json = path == "/remote/hosts"
                ? #"{"hosts":[{"id":"\#(first)","deviceName":"One","online":true,"remoteControlEnabled":true},{"id":"\#(second)","deviceName":"Two","online":true,"remoteControlEnabled":true}]}"#
                : #"{"result":[]}"#
            return .init(type: "application/json", body: Data(json.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let credentials = RemoteCredentials(user: RemoteUser(id: account, email: "update@example.test"),
                                            accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base),
                                   store: MemoryRemoteCredentialStore(credentials),
                                   pairStore: RemotePairStore(service: "org.example.aux.updates.\(account)"))
        let store = RemoteStore(client: client)
        let previous = store.selectedHostID
        defer {
            store.selectedHostID = previous
            store.suspendCatalog()
        }
        await store.start()
        await store.refresh()
        store.selectedHostID = first
        try #require(store.host?.id == first)
        let received = RemoteCliUpdateResult(ok: true, id: "codex", product: "Codex", newVersion: "2.1")
        let failed = RemoteError(code: "PRECONDITION_FAILED", message: "CLI not installed.")
        let normal = try await store.updateResponse { received }
        #expect(normal == received)
        await #expect(throws: failed) {
            try await store.updateResponse { throw failed }
        }

        // Hold each request until the selection changes. Neither the old success nor
        // the late error may reach the handlers that show a toast or fire haptics.
        for success in [true, false] {
            let (started, notify) = AsyncStream<Void>.makeStream()
            let (release, resume) = AsyncStream<Void>.makeStream()
            let pending = Task {
                try await store.updateResponse {
                    notify.finish()
                    for await _ in release {}
                    if !success { throw failed }
                    return received
                }
            }
            for await _ in started {}
            if success {
                store.selectedHostID = second
                #expect(store.host?.id == second)
            } else {
                store.loadDemo("signed-out")
                #expect(store.account == nil)
            }
            resume.finish()
            await #expect(throws: CancellationError.self) { try await pending.value }
        }
    }

    @Test func newerDesktopUpdatesSupersedeJobResultsUntilAnotherPhoneUpdate() {
        var status = RemoteUpdatesStatus(json: [
            "browser": ["lastCheck": ["status": "updated", "message": "Up to date.", "checkedAt": 1800000002000]],
            "clis": [["id": "codex", "lastUpdate": ["ok": true, "at": 1800000002000, "newVersion": "2.1"]]],
            "jobs": [
                ["jobId": "previous", "updatedAt": 1800000001000, "status": "failed", "targets": ["codex"], "error": "Install failed"],
                ["jobId": "earlier", "updatedAt": 1800000001000, "status": "failed", "targets": ["browser"], "error": "Check failed"],
            ],
        ])
        #expect(status.jobMessage(for: "browser", waitingForReconnect: false) == "Up to date.")
        #expect(status.jobMessage(for: "codex", waitingForReconnect: false) == "Updated to 2.1")
        status.lastBrowserCheck?.checkedAt = .distantPast
        status.clis[0].lastUpdate?.at = .distantPast
        #expect(status.jobMessage(for: "browser", waitingForReconnect: false) == "Check failed")
        #expect(status.jobMessage(for: "codex", waitingForReconnect: false) == "Install failed")
    }

    @Test func macUpdatesKeepCompletedCliResultsDuringReconnect() {
        let status = RemoteUpdatesStatus(json: ["jobs": [
            ["jobId": "current", "updatedAt": 1800000240000, "status": "running",
             "targets": ["codex", "claude", "another"], "results": [
                ["id": "codex", "ok": true, "newVersion": "2.0"],
                ["id": "claude", "ok": false, "error": "Install failed"],
             ]],
            ["jobId": "earlier", "updatedAt": 1800000000000, "status": "failed", "targets": ["codex"], "error": "Previous failure"],
        ]])
        #expect(status.jobMessage(for: "codex", waitingForReconnect: true) == "Updated to 2.0")
        #expect(status.jobMessage(for: "claude", waitingForReconnect: true) == "Install failed")
        #expect(status.jobMessage(for: "another", waitingForReconnect: true) == "Waiting for your Mac to reconnect…")
        #expect(status.jobMessage(for: "another", waitingForReconnect: false) == "2 of 3 finished")
        #expect(status.jobMessage(for: "unrelated", waitingForReconnect: true) == nil)
    }

    @Test func finishingAnotherCliDoesNotUndoARetry() {
        let batch: JSONValue = [
            "jobId": "batch", "startedAt": 1800000001000, "updatedAt": 1800000005000,
            "status": "failed", "targets": ["codex", "claude"], "results": [
                ["id": "codex", "ok": false, "error": "First install failed"],
                ["id": "claude", "ok": true, "newVersion": "3.1"],
            ],
        ]
        let retry: JSONValue = [
            "jobId": "retry", "startedAt": 1800000003000, "updatedAt": 1800000004000,
            "status": "completed", "targets": ["codex"], "results": [["id": "codex", "ok": true, "newVersion": "2.2"]],
        ]
        let status = RemoteUpdatesStatus(json: ["jobs": [batch, retry]])
        #expect(status.jobMessage(for: "codex", waitingForReconnect: true) == "Updated to 2.2")
        #expect(status.jobMessage(for: "claude", waitingForReconnect: true) == "Updated to 3.1")
        let desktop = RemoteUpdatesStatus(json: [
            "jobs": [batch],
            "clis": [["id": "codex", "lastUpdate": ["ok": true, "at": 1800000004000, "newVersion": "2.2"]]],
        ])
        #expect(desktop.jobMessage(for: "codex", waitingForReconnect: false) == "Updated to 2.2")
    }

    @Test func aNewCliBatchRetiresAnEarlierDiscoveryError() {
        let stopped: JSONValue = ["jobId": "stopped", "status": "unknown", "targets": [], "error": "Mac restarted"]
        let browser: JSONValue = ["jobId": "browser", "status": "completed", "targets": ["browser"]]
        let pending: JSONValue = ["jobId": "retry", "status": "running", "targets": []]
        let discovered: JSONValue = ["jobId": "retry", "status": "running", "targets": ["codex", "claude"]]
        let completed: JSONValue = ["jobId": "retry", "status": "completed", "targets": ["codex", "claude"]]
        #expect(RemoteUpdatesStatus(json: ["jobs": [stopped, browser]]).cliDiscoveryJob?.error == "Mac restarted")
        #expect(RemoteUpdatesStatus(json: ["jobs": [stopped, pending]]).cliDiscoveryJob?.active == true)
        #expect(RemoteUpdatesStatus(json: ["jobs": [stopped, discovered]]).cliDiscoveryJob == nil)
        #expect(RemoteUpdatesStatus(json: ["jobs": [stopped, completed]]).cliDiscoveryJob == nil)
        #expect(RemoteUpdatesStatus(json: [:]).cliDiscoveryJob == nil)
    }

    @Test func deletingActiveChatClearsApprovalAndIgnoresLateRecordsWithoutLosingDraft() async throws {
        let model = AppModel()
        model.remote.loadDemo("sample")
        let host = try #require(model.remote.host?.id)
        var chat = try #require(model.remote.session("s1"))
        chat.suspension = RemoteDemo.secretRequest
        chat.status = .suspended
        model.remote.upsert(chat)
        await model.agent.openRemote(chat)
        model.agent.draft = "unsent draft"
        #expect(model.agent.pendingSuspension != nil)

        model.remote.handleRemoteDeletion(chat.id, host: host)
        model.agent.remoteRecordArrived(chat, host: host)
        model.remote.upsert(chat, host: host)
        #expect(model.agent.pendingSuspension == nil)
        #expect(model.agent.messages.allSatisfy { $0.suspension == nil })
        #expect(model.agent.openMacChat == nil)
        #expect(model.agent.draft == "unsent draft")
        #expect(model.remote.session(chat.id) == nil)
        #expect(!model.remote.wasDeleted(chat.id, host: "another"))
        let displayed = await model.agent.showRemote(chat)
        #expect(!displayed)

        var running = try #require(model.remote.session("s4"))
        running.status = .running
        await model.agent.openRemote(running)
        #expect(model.agent.isRunning)
        model.remote.handleRemoteDeletion(running.id, host: host)
        #expect(!model.agent.isRunning)
    }

    @Test func secondaryChatListsResetOnHostSwitchSignOutAndDemoExit() async throws {
        let account = UUID().uuidString.lowercased()
        let first = "\(account)-first"
        let second = "\(account)-second"
        let listResponse = Mutex<String>(#"{"result":[{"id":"live-1","title":"Live on First"}]}"#)
        let server = try FixtureServer { path, _ in
            let json: String
            switch path {
            case "/remote/hosts":
                json = #"{"hosts":[{"id":"\#(first)","deviceName":"MacBook","online":true,"remoteControlEnabled":true},{"id":"\#(second)","deviceName":"Studio","online":true,"remoteControlEnabled":true}]}"#
            case "/remote/hosts/\(first)/trpc/sessions.list":
                json = listResponse.withLock { $0 }
            case "/remote/hosts/\(first)/trpc/sessions.listPreviewItems":
                json = #"{"result":{"items":[{"id":"proj-1","title":"Project on First","projectId":"p1"}]}}"#
            case "/remote/hosts/\(second)/trpc/sessions.list":
                json = #"{"result":[{"id":"live-2","title":"Live on Second"}]}"#
            default:
                json = #"{"result":[]}"#
            }
            return .init(type: "application/json", body: Data(json.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "rem03@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.rem03-test.\(account)"))
        let store = RemoteStore(client: client)
        let priorSelection = store.selectedHostID
        defer {
            store.selectedHostID = priorSelection
            store.suspendCatalog()
        }

        await store.start()
        await store.refresh()
        await store.loadAllChats()
        await store.loadProjectChats("p1")
        listResponse.withLock { $0 = #"{"result":[{"id":"arch-1","title":"Archived on First","archivedAt":"2026-12-01T10:00:00Z"}]}"# }
        await store.loadArchivedChats()

        #expect((store.allChats ?? []).map(\.id) == ["live-1"])
        #expect((store.projectChats["p1"] ?? []).map(\.id) == ["proj-1"])
        #expect((store.archivedChats ?? []).map(\.id) == ["arch-1"])

        // A delayed Mac response can still contain rows that have already been deleted.
        store.handleRemoteDeletion("arch-1", host: first)
        await store.loadArchivedChats()
        #expect(store.archivedChats?.isEmpty == true)
        store.handleRemoteDeletion("proj-1", host: first)
        await store.loadProjectChats("p1")
        #expect(store.projectChats["p1"]?.isEmpty == true)
        listResponse.withLock { $0 = #"{"result":[{"id":"live-1","title":"Stale"},{"id":"live-3","title":"New"}]}"# }
        store.handleRemoteDeletion("live-1", host: first)
        await store.loadAllChats()
        await store.refresh()
        #expect(store.session("live-1") == nil)
        #expect(store.allChats?.map(\.id) == ["live-3"])

        // Switching Macs clears all secondary lists immediately.
        store.selectedHostID = second
        #expect(store.allChats == nil)
        #expect(store.projectChats.isEmpty)
        #expect(store.archivedChats == nil)

        // Demo mode and exiting Demo mode also keep secondary lists clean.
        store.loadDemo("ready")
        await store.loadAllChats()
        await store.loadArchivedChats()
        #expect(store.allChats != nil)
        #expect(store.archivedChats != nil)
        await store.signOut()
        #expect(store.allChats == nil)
        #expect(store.projectChats.isEmpty)
        #expect(store.archivedChats == nil)
    }

    @Test func offHostUpsertDoesNotContaminateActiveMacAndMutationsPropagateAcrossAllCaches() async throws {
        let account = UUID().uuidString.lowercased()
        let first = "\(account)-first"
        let second = "\(account)-second"
        let unarchivedCalls = Mutex(0)
        let failArchive = Mutex(false)
        let listResponse = Mutex<String>(#"{"result":[{"id":"live-1","title":"Live Chat","projectId":"p1"}]}"#)
        let server = try FixtureServer { path, _ in
            switch path {
            case "/remote/hosts":
                return .init(type: "application/json", body: Data(#"{"hosts":[{"id":"\#(first)","deviceName":"MacBook","online":true,"remoteControlEnabled":true},{"id":"\#(second)","deviceName":"Studio","online":true,"remoteControlEnabled":true}]}"#.utf8))
            case "/remote/hosts/\(first)/trpc/sessions.list":
                return .init(type: "application/json", body: Data(listResponse.withLock { $0 }.utf8))
            case "/remote/hosts/\(first)/trpc/sessions.listPreviewItems":
                return .init(type: "application/json", body: Data(#"{"result":{"items":[{"id":"old-1","title":"Older Project Chat","projectId":"p1"}]}}"#.utf8))
            case "/remote/hosts/\(second)/trpc/sessions.list":
                return .init(type: "application/json", body: Data(#"{"result":[{"id":"other-1","title":"Studio Chat"}]}"#.utf8))
            case "/remote/hosts/\(first)/trpc/sessions.unarchive":
                unarchivedCalls.withLock { $0 += 1 }
                return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
            case "/remote/hosts/\(first)/trpc/sessions.archive":
                if failArchive.withLock({ $0 }) {
                    return .init(status: 400, type: "application/json", body: Data(#"{"error":{"code":"BAD_REQUEST","message":"Archive failed"}}"#.utf8))
                }
                return .init(type: "application/json", body: Data(#"{"result":{"ok":true}}"#.utf8))
            default:
                return .init(type: "application/json", body: Data(#"{"result":[]}"#.utf8))
            }
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "rem04@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.rem04-test.\(account)"))
        let store = RemoteStore(client: client)
        let priorSelection = store.selectedHostID
        defer {
            store.selectedHostID = priorSelection
            store.suspendCatalog()
        }

        await store.start()
        await store.refresh()
        await store.refreshSidebarChats()
        listResponse.withLock { $0 = #"{"result":[{"id":"live-1","title":"Live Chat","projectId":"p1"},{"id":"old-1","title":"Older Project Chat","projectId":"p1"}]}"# }
        await store.loadAllChats()
        await store.loadProjectChats("p1")
        listResponse.withLock { $0 = #"{"result":[{"id":"arch-1","title":"Old Archived","projectId":"p1","archivedAt":"2026-12-01T10:00:00Z"}]}"# }
        await store.loadArchivedChats()

        // (a) Off-host upsert routes to sidebarChatsByHost without touching active Mac sessions.
        let offHostChat = RemoteSession(id: "studio-push", title: "From Studio Push")
        store.upsert(offHostChat, host: second)
        #expect(!store.sessions.contains(where: { $0.id == "studio-push" }))
        let studioGroup = store.sidebarChatGroups.first { $0.id == second }
        #expect(studioGroup?.chats.contains(where: { $0.id == "studio-push" }) == true)

        // (c) Renaming & pinning a chat outside the newest 100 updates allChats and projectChats.
        let older = try #require(store.projectChats["p1"]?.first { $0.id == "old-1" })
        store.rename(older, to: "Renamed Project Chat")
        store.setPinned(older, true)
        #expect(store.projectChats["p1"]?.first { $0.id == "old-1" }?.title == "Renamed Project Chat")
        #expect(store.projectChats["p1"]?.first { $0.id == "old-1" }?.pinned == true)
        #expect(store.allChats?.first { $0.id == "old-1" }?.title == "Renamed Project Chat")
        #expect(store.allChats?.first { $0.id == "old-1" }?.pinned == true)

        // Archiving propagates to sessions, allChats, projectChats, archivedChats, and sidebar cache.
        let live = try #require(store.session("live-1"))
        store.archive(live)
        #expect(store.session("live-1") == nil)
        #expect(store.allChats?.contains(where: { $0.id == "live-1" }) == false)
        #expect(store.archivedChats?.contains(where: { $0.id == "live-1" }) == true)

        // Unarchiving calls sessions.unarchive and restores across caches.
        let archived = try #require(store.archivedChats?.first { $0.id == "arch-1" })
        store.unarchive(archived)
        #expect(store.archivedChats?.contains(where: { $0.id == "arch-1" }) == false)
        #expect(store.session("arch-1")?.archivedAt == nil)
        #expect(store.allChats?.contains(where: { $0.id == "arch-1" }) == true)
        #expect(store.projectChats["p1"]?.contains(where: { $0.id == "arch-1" }) == true)
        try await Task.sleep(for: .milliseconds(100))
        #expect(unarchivedCalls.withLock { $0 } == 1)

        // Failed archive rollback while switched to another Mac must NOT inject Mac A's chat into Mac B's sessions.
        failArchive.withLock { $0 = true }
        let restored = try #require(store.session("arch-1"))
        store.archive(restored)
        store.selectedHostID = second
        try await Task.sleep(for: .milliseconds(150))
        #expect(!store.sessions.contains(where: { $0.id == "arch-1" }))
    }

    @Test func loadAllChatsAndLoadArchivedChatsSurfaceErrorsAndRecoverOnRetry() async throws {
        let account = UUID().uuidString.lowercased()
        let host = "\(account)-mac"
        let mode = Mutex("live")
        let server = try FixtureServer { path, _ in
            switch path {
            case "/remote/hosts":
                return .init(type: "application/json", body: Data(#"{"hosts":[{"id":"\#(host)","deviceName":"Mac","online":true,"remoteControlEnabled":true}]}"#.utf8))
            case "/remote/hosts/\(host)/trpc/sessions.list":
                switch mode.withLock({ $0 }) {
                case "fail":
                    return .init(status: 400, type: "application/json", body: Data(#"{"error":{"code":"BAD_REQUEST","message":"Mac busy"}}"#.utf8))
                case "recovered":
                    return .init(type: "application/json", body: Data(#"{"result":[{"id":"restored-1","title":"Recovered","archivedAt":"2026-12-01T10:00:00Z"}]}"#.utf8))
                default:
                    return .init(type: "application/json", body: Data(#"{"result":[{"id":"live-1","title":"Live"}]}"#.utf8))
                }
            default:
                return .init(type: "application/json", body: Data(#"{"result":[]}"#.utf8))
            }
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "rem22@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.rem22-test.\(account)"))
        let store = RemoteStore(client: client)
        let priorSelection = store.selectedHostID
        defer {
            store.selectedHostID = priorSelection
            store.suspendCatalog()
        }

        await store.start()
        await store.refresh()

        mode.withLock { $0 = "fail" }
        await store.loadAllChats()
        await store.loadArchivedChats()
        #expect(store.allChatsProblem != nil)
        #expect(store.archivedChatsProblem != nil)
        #expect(!store.allChatsLoading)
        #expect(!store.archivedChatsLoading)

        mode.withLock { $0 = "recovered" }
        await store.loadAllChats()
        await store.loadArchivedChats()
        #expect(store.allChatsProblem == nil)
        #expect(store.archivedChatsProblem == nil)
        #expect((store.allChats ?? []).map(\.id) == ["restored-1"])
        #expect((store.archivedChats ?? []).map(\.id) == ["restored-1"])
    }

    @Test func openChatRefreshesHostsWhenTargetMacIsNotYetInHostsList() async throws {
        let account = UUID().uuidString.lowercased()
        let first = "\(account)-first"
        let second = "\(account)-second"
        let includeSecond = Mutex(false)
        let server = try FixtureServer { path, _ in
            switch path {
            case "/remote/hosts":
                if includeSecond.withLock({ $0 }) {
                    return .init(type: "application/json", body: Data(#"{"hosts":[{"id":"\#(first)","deviceName":"MacBook","online":true,"remoteControlEnabled":true},{"id":"\#(second)","deviceName":"Studio","online":true,"remoteControlEnabled":true}]}"#.utf8))
                }
                return .init(type: "application/json", body: Data(#"{"hosts":[{"id":"\#(first)","deviceName":"MacBook","online":true,"remoteControlEnabled":true}]}"#.utf8))
            case "/remote/hosts/\(first)/trpc/sessions.list":
                return .init(type: "application/json", body: Data(#"{"result":[{"id":"mac1-chat","title":"Mac 1"}]}"#.utf8))
            case "/remote/hosts/\(second)/trpc/sessions.get":
                return .init(type: "application/json", body: Data(#"{"result":{"id":"mac2-chat","title":"Mac 2"}}"#.utf8))
            default:
                return .init(type: "application/json", body: Data(#"{"result":[]}"#.utf8))
            }
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "openchat@example.test")
        let creds = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(creds),
                                   pairStore: RemotePairStore(service: "org.example.aux.openchat-test.\(account)"))
        let app = AppModel()
        let store = RemoteStore(client: client)
        store.attach(to: app)
        let priorSelection = store.selectedHostID
        defer {
            store.selectedHostID = priorSelection
            store.suspendCatalog()
        }

        await store.start()
        await store.refresh()
        #expect(store.hosts.map(\.id) == [first])

        // Mac 2 comes online after initial load; openChat must refresh hosts even though hosts is non-empty.
        includeSecond.withLock { $0 = true }
        await store.openChat("mac2-chat", host: second, requiredAccount: account)
        #expect(store.hosts.map(\.id).contains(second))
        #expect(store.host?.id == second)
        #expect(store.session("mac2-chat")?.title == "Mac 2")
    }

    @Test func cancelLocalPairingAbortsInFlightLocalPairingCleanly() async throws {
        let key = P256.KeyAgreement.PrivateKey().publicKey.x963Representation
        let secret = Data(repeating: 0xAB, count: 32)
        func base64URL(_ data: Data) -> String {
            data.base64EncodedString()
                .replacingOccurrences(of: "+", with: "-")
                .replacingOccurrences(of: "/", with: "_")
                .replacingOccurrences(of: "=", with: "")
        }
        var components = URLComponents(string: "auxremote://pair")!
        components.queryItems = [
            .init(name: "v", value: "2"),
            .init(name: "id", value: "local-mac-1"),
            .init(name: "name", value: "LocalMac"),
            .init(name: "account", value: "0"),
            .init(name: "pk", value: base64URL(key)),
            .init(name: "s", value: base64URL(secret)),
            .init(name: "h", value: "192.0.2.1"),
            .init(name: "p", value: "9"),
        ]
        let invitation = try RemotePairingInvitation(url: try #require(components.url))
        let store = RemoteStore()
        let pairing = Task { await store.pairLocally(invitation) }
        try await Task.sleep(for: .milliseconds(30))
        #expect(store.localPairing == .pairing("LocalMac"))

        store.cancelLocalPairing()
        #expect(store.localPairing == nil)
        let result = await pairing.value
        #expect(result == nil)
        #expect(store.localPairing == nil)
    }

    @Test func scannerMatchesNonFirstPayloadAndResetsAfterFailure() {
        let controller = QRScanner.ScannerController()
        controller.schemes = ["auxremote"]
        var scanned: [URL] = []
        controller.onCode = { scanned.append($0) }

        let t0 = ContinuousClock.now
        // First payload is unrelated https URL; second is matching auxremote link.
        controller.handleScannedPayloads(["https://example.com", "auxremote://pair?h=first"], now: t0)
        #expect(scanned.map(\.absoluteString) == ["auxremote://pair?h=first"])
        #expect(controller.delivered)

        // Locked while delivered.
        controller.handleScannedPayloads(["auxremote://pair?h=second"], now: t0 + .milliseconds(100))
        #expect(scanned.count == 1)

        // After pairing fails and resets scanning, a NEW code scans immediately while the exact same failed code waits 2 s.
        controller.updateScanning(paused: false, resetToken: 1)
        #expect(!controller.delivered)
        controller.handleScannedPayloads(["auxremote://pair?h=first"], now: t0 + .milliseconds(500))
        #expect(scanned.count == 1)
        controller.handleScannedPayloads(["auxremote://pair?h=second"], now: t0 + .milliseconds(500))
        #expect(scanned.map(\.absoluteString) == ["auxremote://pair?h=first", "auxremote://pair?h=second"])
    }

    @Test func gitActionResultsSurfacePullRequestLinkCommitHashAndBranchName() {
        let commit = RemoteGitResult.commit(["commit": .string("1234567890abcdef")])
        #expect(commit.message == "Committed 1234567.")
        #expect(commit.detail == "1234567890abcdef")

        let branch = RemoteGitResult.branch(["branch": .string("feat/remote-ui")])
        #expect(branch.message == "Created branch feat/remote-ui.")
        #expect(branch.detail == "feat/remote-ui")

        let push = RemoteGitResult.push(["pushed": .bool(true)], branch: "feat/remote-ui")
        #expect(push.message == "Pushed feat/remote-ui.")

        let pr = RemoteGitResult.pullRequest(["url": .string("https://github.com/example/field-notes/pull/99"), "created": .bool(true)])
        #expect(pr.url?.absoluteString == "https://github.com/example/field-notes/pull/99")
        #expect(pr.urlLabel == "Open Pull Request")

        let compare = RemoteGitResult.pullRequest(["url": .string("https://github.com/example/field-notes/compare/main...feat"), "created": .bool(false)])
        #expect(compare.url?.absoluteString == "https://github.com/example/field-notes/compare/main...feat")
        #expect(compare.urlLabel == "Open Compare Page")

        // Untrusted non-http(s) URL schemes are rejected.
        let unsafe = RemoteGitResult.pullRequest(["url": .string("javascript:alert(1)"), "created": .bool(true)])
        #expect(unsafe.url == nil)
    }

    @Test func auxLinkManualURLParserRejectsMalformedInput() {
        #expect(PairingView.parseManualURL("") == nil)
        #expect(PairingView.parseManualURL("   ") == nil)
        #expect(PairingView.parseManualURL("not a url at all") == nil)
        #expect(PairingView.parseManualURL("example.com/pair") == nil)
        #expect(PairingView.parseManualURL("  auxlink://pair?h=127.0.0.1  ")?.scheme == "auxlink")
    }
}
