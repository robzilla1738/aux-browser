import AuxRemote
import Foundation
import Synchronization
import Testing
@testable import Aux

struct RemoteFeedTests {
    @MainActor @Test func relayPresenceAndASealedAnswerAreDistinct() {
        var host = RemoteHost(id: "a", deviceName: "Build Mac", online: false)
        #expect(MacHome.stateWord(host) == "Offline")
        host.sealedReachable = true
        #expect(!host.online)
        #expect(host.state == .online)
        host.remoteControlEnabled = false
        #expect(host.state == .disabled)
        host.sealedReachable = false
        host.remoteControlEnabled = true
        #expect(host.state == .offline)
    }

    @Test func aSleepingMacBacksOffAndAnActiveMacResumesQuickly() {
        var retry = RemoteStore.FeedReconnect()
        let sleeping = (0..<6).map { _ in retry.delay(online: false, busy: false) }
        #expect(sleeping == [5, 10, 20, 40, 60, 60].map(Duration.seconds))

        retry.reset()
        let working = (0..<4).map { _ in retry.delay(online: true, busy: true) }
        #expect(working == [4, 8, 15, 15].map(Duration.seconds))

        retry.reset()
        let resumed = retry.delay(online: true, busy: false)
        #expect(resumed == .seconds(5))
    }

    /// A chat socket that keeps closing, as one for a chat the Mac can't open does after answering an error, backs off
    /// whatever frames it sent; only one that stayed up starts the waits over.
    @Test func aChatSocketThatKeepsClosingBacksOffUntilOneStaysUp() {
        var reconnect = AgentStore.ChatReconnect()
        let quick: [Duration] = (0..<6).map { _ in reconnect.delay(after: .milliseconds(200)) }
        #expect(quick == [1, 2, 5, 10, 30, 30].map { .seconds($0) })
        #expect(reconnect.delay(after: .seconds(45)) == .seconds(1))
        #expect(reconnect.delay(after: .zero) == .seconds(2))
        // A stream the relay refused for the minute's opens waits 10 s, then longer while refusals keep coming.
        #expect(reconnect.delay(after: .zero, error: RemoteError.streamsRateLimited) == .seconds(10))
        #expect(reconnect.delay(after: .zero, error: RemoteError.streamsRateLimited) == .seconds(20))
        #expect(reconnect.delay(after: .zero, error: RemoteError.streamsRateLimited) == .seconds(40))
    }

    @MainActor
    @Test func sidebarListsEachOnlineMacAndSelectsTheChatsOrigin() async throws {
        let account = UUID().uuidString.lowercased()
        let first = "\(account)-first"
        let second = "\(account)-second"
        let offline = "\(account)-offline"
        let requests = Mutex<[String]>([])
        let server = try FixtureServer { path, _ in
            requests.withLock { $0.append(path) }
            let body: String
            switch path {
            case "/remote/hosts":
                body = #"{"hosts":[{"id":"\#(first)","deviceName":"MacBook","online":true,"remoteControlEnabled":true},{"id":"\#(second)","deviceName":"Studio","online":true,"remoteControlEnabled":true},{"id":"\#(offline)","online":false,"remoteControlEnabled":true}]}"#
            case "/remote/hosts/\(first)/trpc/sessions.list":
                body = #"{"result":[{"id":"shared-id","title":"Laptop chat"}]}"#
            case "/remote/hosts/\(first)/trpc/remoteControl.status", "/remote/hosts/\(second)/trpc/remoteControl.status":
                body = #"{"result":{"capabilities":{"features":["chat-search-v1"]}}}"#
            case "/remote/hosts/\(first)/trpc/chats.search":
                body = #"{"result":{"chats":[{"sessionId":"laptop-deep"}]}}"#
            case "/remote/hosts/\(second)/trpc/chats.search":
                body = #"{"result":{"chats":[{"sessionId":"studio-deep"}]}}"#
            case "/remote/hosts/\(first)/trpc/sessions.listPreviewItems":
                body = #"{"result":{"items":[{"id":"laptop-deep","title":"Laptop deep match"}]}}"#
            case "/remote/hosts/\(second)/trpc/sessions.listPreviewItems":
                body = #"{"result":{"items":[{"id":"studio-deep","title":"Studio deep match"}]}}"#
            case "/remote/hosts/\(second)/trpc/sessions.list":
                body = #"{"result":[{"id":"shared-id","title":"Studio chat","status":"suspended","suspension":{"id":"s1","kind":"approval","toolCallId":"tool-1","request":{"scope":{"type":"tool","tool":"bash","args":{}}}}}]}"#
            default:
                body = #"{"result":[]}"#
            }
            return .init(type: "application/json", body: Data(body.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: account, email: "sidebar@example.test")
        let credentials = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(credentials),
                                   pairStore: RemotePairStore(service: "org.example.aux.sidebar-test.\(account)"))
        let store = RemoteStore(client: client)
        let priorSelection = store.selectedHostID
        defer {
            store.selectedHostID = priorSelection
            store.suspendCatalog()
        }

        await store.start()
        await store.refresh()
        await store.refreshSidebarChats()

        #expect(store.sidebarChatGroups.map(\.id) == [first, second])
        #expect(store.sidebarChatGroups.flatMap(\.chats).map(\.title) == ["Laptop chat", "Studio chat"])
        #expect(store.needsYou.isEmpty)
        #expect(store.needsYouAcrossMacs.map(\.title) == ["Studio chat"])
        let fullText = await store.searchSidebarChats(query: "deep")
        #expect(fullText[first]?.map(\.id) == ["laptop-deep"])
        #expect(fullText[second]?.map(\.id) == ["studio-deep"])
        #expect(requests.withLock { $0.contains("/remote/hosts/\(first)/trpc/chats.search") })
        #expect(requests.withLock { $0.contains("/remote/hosts/\(second)/trpc/chats.search") })
        #expect(!requests.withLock { $0.contains("/remote/hosts/\(offline)/trpc/sessions.list") })
        #expect(!store.selectSidebarChatHost(offline))
        #expect(store.selectSidebarChatHost(second))
        #expect(store.host?.id == second)
        #expect(store.session("shared-id")?.title == "Studio chat")
        #expect(store.sidebarChatGroups.map(\.id) == [second, first])
        await store.signOut()
        #expect(store.sidebarChatGroups.isEmpty)
    }

    /// The one list across Macs opens as this device kept it, each Mac as last seen, while the Macs are still asked.
    @MainActor
    @Test func anotherMacsChatsShowAsKeptUntilThatMacAnswers() async throws {
        let account = UUID().uuidString.lowercased()
        let first = "\(account)-first", second = "\(account)-second"
        let secondAnswers = Mutex(true)
        let reachable = Mutex(true)
        let server = try FixtureServer { path, _ in
            // No fresh tab payload in this fixture. A valid empty list would deliberately replace the cache.
            if !reachable.withLock({ $0 }) || path.hasSuffix("/tabs.list") {
                return .init(status: 503, type: "application/json", body: Data(#"{"error":{"code":"UNAVAILABLE","message":"Asleep"}}"#.utf8))
            }
            let body: String
            switch path {
            case "/remote/hosts":
                body = #"{"hosts":[{"id":"\#(first)","deviceName":"MacBook","online":true,"remoteControlEnabled":true},{"id":"\#(second)","deviceName":"Studio","online":true,"remoteControlEnabled":true}]}"#
            case "/remote/hosts/\(first)/trpc/sessions.list":
                body = #"{"result":[{"id":"laptop","title":"Laptop chat"}]}"#
            case "/remote/hosts/\(second)/trpc/sessions.list":
                guard secondAnswers.withLock({ $0 }) else { return .init(status: 503, type: "application/json", body: Data(#"{"error":{"code":"UNAVAILABLE","message":"Asleep"}}"#.utf8)) }
                body = #"{"result":[{"id":"studio","title":"Studio chat"}]}"#
            default:
                body = #"{"result":[]}"#
            }
            return .init(type: "application/json", body: Data(body.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let folder = URL.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let user = RemoteUser(id: account, email: "kept@example.test")
        let credentials = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let tabsFile = folder.appending(path: "MacTabs.json")
        func store() -> RemoteStore {
            let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(credentials),
                                       pairStore: RemotePairStore(service: "org.example.aux.kept-test.\(account)"))
            return RemoteStore(client: client, tabsCache: MacTabsCache(file: tabsFile),
                               cache: MacCache(file: folder.appending(path: "MacCache.sqlite")))
        }
        let priorSelection = UserDefaults.standard.string(forKey: "remote.host")
        let priorMacs = UserDefaults.standard.data(forKey: "remote.lastMacs")
        defer {
            UserDefaults.standard.set(priorSelection, forKey: "remote.host")
            UserDefaults.standard.set(priorMacs, forKey: "remote.lastMacs")
        }

        let earlier = store()
        await earlier.start()
        earlier.selectedHostID = first
        await earlier.refresh()
        await earlier.refreshSidebarChats()
        #expect(earlier.inboxRows(allMacs: true).map(\.id) == ["\(first)/laptop", "\(second)/studio"])
        earlier.suspendCatalog()

        let tab = RemoteMacTab(id: "tab", url: URL(string: "https://example.test/")!, title: "Example", active: true)
        let spaces = [RemoteMacSpace(id: "space", label: "Research", tabs: [tab], spaceID: "space", order: 0)]
        let tabsCache = MacTabsCache(file: tabsFile)
        await tabsCache.save(spaces, account: account, host: first)
        await tabsCache.save([], account: account, host: second)
        secondAnswers.withLock { $0 = false }
        let later = store()
        defer { later.suspendCatalog() }
        // Simulate an upgrade from an app that kept relay presence between launches.
        let old = #"{"account":"\#(account)","macs":[{"id":"\#(first)","name":"MacBook","enabled":true,"online":true},{"id":"\#(second)","name":"Studio","enabled":true,"online":true}]}"#
        UserDefaults.standard.set(Data(old.utf8), forKey: "remote.lastMacs")
        await later.start()
        #expect(later.launchReady)
        #expect(later.macSpaces == spaces)
        #expect(later.host?.id == first)
        #expect(later.hosts.map(\.state) == [.offline, .offline])
        #expect(!later.isReady && later.checkingConnection)
        #expect(MacHome.statusLine(later) == "Connecting…")
        #expect(later.sessions.first?.id == "laptop")
        await later.refreshSidebarChats()
        #expect(later.inboxRows(allMacs: true).map(\.id) == ["\(first)/laptop", "\(second)/studio"])
        reachable.withLock { $0 = false }
        await later.refresh()
        #expect(!later.checkingConnection && MacHome.statusLine(later) == "Offline")
        let stale = ContinuousClock.now
        later.receivePairingNotice(host: first, account: account, started: stale, confirmed: false)
        #expect(!later.isReady && !later.needsPairing)
        #expect(later.uncertainPairingHost == first && !later.checkingConnection)
        #expect(later.sessions.first?.id == "laptop")
        #expect(later.macSpaces == spaces)
        reachable.withLock { $0 = true }
        await later.refresh()
        #expect(later.isReady && later.uncertainPairingHost == nil)
        #expect(!later.checkingConnection && MacHome.statusLine(later) == "Online")
        later.receivePairingNotice(host: first, account: account, started: stale, confirmed: true)
        later.receivePairingNotice(host: second, account: account, started: .now, confirmed: true)
        later.receivePairingNotice(host: first, account: "other", started: .now, confirmed: true)
        #expect(later.isReady && !later.needsPairing)
        await later.refreshSidebarChats()
        #expect(later.hosts.last?.state == .offline)
        secondAnswers.withLock { $0 = true }
        await later.refreshSidebarChats()
        #expect(later.hosts.last?.state == .online)
        #expect(later.inboxRows(allMacs: true).map(\.id) == ["\(first)/laptop", "\(second)/studio"])
        reachable.withLock { $0 = false }
        await later.refresh()
        #expect(!later.isReady && !later.needsPairing)
        #expect(!later.checkingConnection && MacHome.statusLine(later) == "Offline")
        #expect(later.macSpaces == spaces)
        later.receivePairingNotice(host: first, account: account, started: .now, confirmed: true)
        #expect(!later.isReady && later.needsPairing)
        #expect(later.sessions.isEmpty && later.macSpaces.isEmpty)
    }

    @MainActor
    @Test func anIdleMacRetriesOnlyMissingCatalogFieldsBeyondTheInitialBurst() async throws {
        let host = UUID().uuidString.lowercased()
        let requests = Mutex<[String: Int]>([:])
        let pauses = Mutex<[Duration]>([])
        let server = try FixtureServer { path, _ in
            let attempt = requests.withLock { counts in
                counts[path, default: 0] += 1
                return counts[path, default: 0]
            }
            let body: String
            switch path {
            case "/remote/hosts":
                body = #"{"hosts":[{"id":"\#(host)","online":true,"remoteControlEnabled":true}]}"#
            case "/remote/hosts/\(host)/trpc/projects.list":
                body = #"{"result":[{"id":"first","name":"Fixture Project"}]}"#
            case "/remote/hosts/\(host)/trpc/remoteControl.status":
                body = #"{"result":{"capabilities":{"features":["\#(RemoteFeature.durableChatCommand.rawValue)"]}}}"#
            case "/remote/hosts/\(host)/trpc/models.listAvailable":
                guard attempt == 6 else { return .init(status: 503, body: Data()) }
                body = #"{"result":[{"id":"fixture","name":"Fixture Model","provider":"openai"}]}"#
            default:
                body = #"{"result":[]}"#
            }
            return .init(type: "application/json", body: Data(body.utf8))
        }
        try await server.start()
        defer { server.stop() }
        let user = RemoteUser(id: host, email: "catalog@example.test")
        let credentials = RemoteCredentials(user: user, accessToken: "fixture", refreshToken: "fixture", expiresAt: .distantFuture)
        let client = RemoteControl(endpoints: .init(api: server.base, relay: server.base), store: MemoryRemoteCredentialStore(credentials),
                                   pairStore: RemotePairStore(service: "org.example.aux.catalog-test.\(host)"))
        let store = RemoteStore(client: client, catalogSleep: { delay in
            try Task.checkCancellation()
            pauses.withLock { $0.append(delay) }
        })
        defer { store.suspendCatalog() }

        await store.start()
        await store.refresh()
        let deadline = ContinuousClock.now + .seconds(5)
        while store.models.isEmpty, ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }

        #expect(store.models.map(\.id) == ["fixture"])
        #expect(store.projects.map(\.id) == ["first"])
        #expect(store.features.contains(.durableChatCommand))
        #expect(pauses.withLock { $0 } == [2, 10, 30, 60, 60].map(Duration.seconds))
        #expect(requests.withLock { $0["/remote/hosts/\(host)/trpc/models.listAvailable"] } == 6)
        #expect(requests.withLock { $0["/remote/hosts/\(host)/trpc/projects.list"] } == 1)
        #expect(requests.withLock { $0["/remote/hosts/\(host)/trpc/remoteControl.status"] } == 1)
    }
}
