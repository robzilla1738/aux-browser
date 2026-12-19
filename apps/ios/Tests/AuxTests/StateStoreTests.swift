import Foundation
import Testing
@testable import Aux

/// What's saved between launches survives a file an update can't fully read.
@MainActor
struct StateStoreTests {
    private func file(_ name: String) -> URL { URL.applicationSupportDirectory.appending(path: name) }

    private func leftovers(of name: String) throws -> [URL] {
        let stem = name.replacingOccurrences(of: ".json", with: "")
        return try FileManager.default.contentsOfDirectory(at: .applicationSupportDirectory, includingPropertiesForKeys: nil)
            .filter { $0.lastPathComponent.hasPrefix(stem) }
    }

    @Test func localStateDecodeScale() throws {
        let clock = ContinuousClock()
        let stamp = Date(timeIntervalSince1970: 1_700_000_000)
        for count in [0, 100, 1_000, 10_000] {
            var state = LocalState.initial
            let tool = String(repeating: "page result ", count: 300)
            state.chats = (0..<count).map { id in
                LocalChat(id: "\(id)", title: "Chat \(id)", updatedAt: stamp,
                          messages: [.init(role: .user, text: "Query \(id)", createdAt: stamp),
                                     .init(role: .assistant, text: "Answer \(id)", createdAt: stamp)],
                          agentTurns: [.user("Query \(id)"), .tool(callID: "\(id)", name: "read_page", content: tool), .assistant("Answer \(id)")])
            }
            state.history = (0..<count).map { HistoryItem(url: URL(string: "https://example.test/\($0)")!, title: "Page \($0)", visitedAt: stamp) }
            let encoder = JSONEncoder()
            encoder.dateEncodingStrategy = .iso8601
            let data = try encoder.encode(state)
            let decoder = JSONDecoder()
            decoder.dateDecodingStrategy = .iso8601
            let start = clock.now
            let loaded = try decoder.decode(LocalState.self, from: data)
            print("LocalState chats=\(count) bytes=\(data.count) decode=\(start.duration(to: clock.now))")
            #expect(loaded.chats == state.chats)
            #expect(loaded.history == state.history)
        }
    }

    @Test func launchReadIsConsumedOnceAndRetainsEveryTurn() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(at: file(name)) }
        var state = LocalState.initial
        state.activeSpaceID = state.spaces[1].id
        state.chats = [.init(id: "chat", title: "Title", updatedAt: Date(timeIntervalSince1970: 123), messages: [],
                             agentTurns: [.tool(callID: "call", name: "read_page", content: "Earlier result")])]
        StateStore(filename: name).flush(state)
        let store = StateStore(filename: name, preload: true)
        let saved = store.load()
        #expect(saved.activeSpaceID == state.activeSpaceID)
        #expect(saved.chats == state.chats)
        store.flush(.initial)
        #expect(store.load().chats.isEmpty)
    }

    @Test func relaunchDuringDebounceOpensTheSpaceJustSelected() {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(at: file(name)) }
        let store = StateStore(filename: name)
        var state = store.load()
        #expect(state.activeSpaceID == state.spaces[0].id)
        store.flush(state)
        state.activeSpaceID = state.spaces[1].id
        store.save(state)

        let relaunched = StateStore(filename: name).load()
        #expect(relaunched.activeSpaceID == state.activeSpaceID)
        #expect(relaunched.spaces.last?.theme == state.spaces.last?.theme)

        // A later background save is authoritative, even if the selection changed again.
        store.flush(.initial)
        #expect(StateStore(filename: name).load().activeSpaceID == LocalState.initial.activeSpaceID)
    }

    @Test func remoteSpaceReturnsWhenItsMacLoadsWithoutChangingTheLocalSelection() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        let store = StateStore(filename: name)
        defer {
            store.remoteSpaceIDs = [:]
            try? FileManager.default.removeItem(at: file(name))
        }
        let model = AppModel(store: store)
        let local = model.activeSpace.id
        model.remote.loadDemo("ready")
        let selected = try #require(model.spaces.last { model.isMacSpace($0.id) })
        #expect(model.activeSpace.id != selected.id)
        model.switchSpace(to: selected.id)
        #expect(model.activeSpace.id == selected.id)

        let reopened = AppModel(store: StateStore(filename: name))
        #expect(reopened.activeSpace.id == local)
        reopened.remote.loadDemo("ready")
        #expect(reopened.activeSpace.id == selected.id)
        store.flush(model.state)
        store.remoteSpaceIDs = ["u1": ["another-host": selected.id], "another-account": ["h1": selected.id]]
        let other = AppModel(store: StateStore(filename: name))
        other.remote.loadDemo("ready")
        #expect(other.activeSpace.id == other.spaces.first?.id)
    }

    @Test func phoneSpacesKeepTheirTabsAndPinsAlongsideTheMac() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        let store = StateStore(filename: name)
        defer {
            store.remoteSpaceIDs = [:]
            try? FileManager.default.removeItem(at: file(name))
        }
        let model = AppModel(store: store)
        var phone = model.activeSpace
        let page = try #require(URL(string: "https://example.com/local"))
        let tab = model.open(page, present: false)
        model.pin(url: page, title: "Only here")
        model.remote.loadDemo("ready")
        let mac = model.activeSpace
        #expect(model.isMacSpace(mac.id))
        #expect(!model.tabs.contains { $0.id == tab })
        #expect(!model.isPinned(page))
        #expect(model.spaces.contains { $0.id == phone.id })
        model.switchSpace(to: phone.id)
        #expect(model.tabs.contains { $0.id == tab })
        #expect(model.isPinned(page))
        phone.id = UUID().uuidString
        phone.name = "Study"
        model.saveLocalSpace(phone)
        let reopened = AppModel(store: StateStore(filename: name))
        reopened.remote.loadDemo("ready")
        #expect(reopened.activeSpace.id == phone.id)
        reopened.deleteLocalSpace(phone.id)
        #expect(!reopened.isMacSpace(reopened.activeSpace.id))
        #expect(!reopened.spaces.contains { $0.id == phone.id })
        reopened.switchSpace(to: mac.id)
        #expect(reopened.activeSpace.id == mac.id)
    }

    @Test func unavailableStateRetriesWithoutOverwritingTheSelectedSpace() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(at: file(name)) }
        var state = LocalState.initial
        state.activeSpaceID = state.spaces[1].id
        // A directory at the file path produces a read error distinct from a fresh install.
        try FileManager.default.createDirectory(at: file(name), withIntermediateDirectories: true)
        let store = StateStore(filename: name, preload: true)
        _ = store.load()
        #expect(store.needsReload)
        store.save(.initial)
        store.flush(.initial)
        try FileManager.default.removeItem(at: file(name))
        try JSONEncoder().encode(state).write(to: file(name))
        #expect(store.retryLoadIfNeeded()?.activeSpaceID == state.activeSpaceID)
        #expect(store.mayWrite)
        #expect(!store.needsReload)
    }

    @Test func homeActionsOpenANewSearchInTheNamedSpaceOrPrivatelyAndMissingSpacesOfferAChoice() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        let store = StateStore(filename: name)
        let model = AppModel(store: store)
        let original = model.settings
        defer {
            model.settings = original
            store.flush(model.state)
            try? FileManager.default.removeItem(at: file(name))
        }
        let work = try #require(model.spaces.last)
        model.sheet = .settings
        model.handle(AuxDeepLink.make("new-tab", ["private": "1"]))
        #expect(model.sheet == nil)
        #expect(model.search?.isPrivate == true)
        #expect(model.showsPrivateLook)
        model.handle(AuxDeepLink.make("new-tab", ["space": work.id]))
        #expect(model.settings.screen == .browse)
        #expect(model.activeSpace.id == work.id)
        #expect(model.search?.origin == .newTab)
        #expect(model.search?.isPrivate == false)
        #expect(!model.showsPrivateLook)
        model.handle(AuxDeepLink.make("new-tab", ["space": "gone"]))
        #expect(model.sheet == .chooseTabSpace)
        #expect(model.search == nil)
        #expect(model.activeSpace.id == work.id)
        model.beginTab(in: work.id)
        #expect(model.sheet == nil)
        #expect(model.search?.origin == .newTab)
    }

    @Test func creatingAndDeletingASpaceSurviveImmediateRelaunch() {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(at: file(name)) }
        let model = AppModel(store: StateStore(filename: name))
        var space = model.activeSpace
        space.id = UUID().uuidString
        space.name = "Research"
        model.saveLocalSpace(space)
        #expect(StateStore(filename: name).load().activeSpaceID == space.id)
        model.deleteLocalSpace(space.id)
        let restored = StateStore(filename: name).load()
        #expect(!restored.spaces.contains { $0.id == space.id })
        #expect(restored.activeSpaceID == model.activeSpace.id)
    }

    @Test func temporarySessionKeepsItsTabsAcrossActivationAndLeavesTheFileUntouched() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(at: file(name)) }
        try FileManager.default.createDirectory(at: file(name), withIntermediateDirectories: true)
        let store = StateStore(filename: name)
        let model = AppModel(store: store)
        model.reloadStateIfNeeded()
        model.continueWithoutSaving()
        let tab = model.open(try #require(URL(string: "https://example.test/")), present: false)
        try FileManager.default.removeItem(at: file(name))
        let saved = try JSONEncoder().encode(LocalState.initial)
        try saved.write(to: file(name))
        model.reloadStateIfNeeded()
        store.flush(model.state)
        #expect(model.stateRecovery == nil)
        #expect(model.state.tabs.map(\.id) == [tab])
        #expect(try Data(contentsOf: file(name)) == saved)
    }

    @Test func linksReceivedWhileLockedOpenOnceInTheRecoveredSpaceAndKeepTheirSource() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(at: file(name)) }
        let store = StateStore(filename: name)
        try FileManager.default.createDirectory(at: file(name), withIntermediateDirectories: true)
        let model = AppModel(store: store)
        let original = model.settings.confirmOutsideLinks
        defer { model.settings.confirmOutsideLinks = original }
        model.settings.confirmOutsideLinks = true
        let page = try #require(URL(string: "https://example.test/"))
        let action = try #require(URL(string: "aux://ask?q=Example"))
        let nextAction = try #require(URL(string: "aux://ask?q=Followup"))
        #expect(model.stateRecovery == .unlocking)
        model.reloadStateIfNeeded()
        #expect(model.stateRecovery == .unavailable)
        model.handle(page, from: .outside)
        model.handle(action, from: .outside)
        model.handle(nextAction, from: .outside)
        #expect(model.state.tabs.isEmpty)
        #expect(model.outsideLink == nil)

        try FileManager.default.removeItem(at: file(name))
        var state = LocalState.initial
        state.activeSpaceID = state.spaces[1].id
        try JSONEncoder().encode(state).write(to: file(name))
        model.reloadStateIfNeeded(foreground: false)
        #expect(model.stateRecovery == nil)
        #expect(model.activeSpace.id == state.activeSpaceID)
        let nextPage = page.appending(path: "next")
        model.handle(nextPage, from: .outside)
        #expect(model.state.tabs.isEmpty)
        model.reloadStateIfNeeded()
        model.reloadStateIfNeeded()
        #expect(model.state.tabs.map(\.spaceID) == [state.activeSpaceID, state.activeSpaceID])
        #expect(model.state.tabs.compactMap(\.url) == [page, nextPage])
        #expect(model.outsideLink?.url == action)
        model.outsideLink = nil
        model.showNextConfirmation()
        #expect(model.outsideLink?.url == nextAction)
        model.outsideLink = nil
        model.showNextConfirmation()
        #expect(model.outsideLink == nil)
        store.flush(model.state)
    }

    @Test func oneTabThatCannotBeReadDoesNotCostTheRest() throws {
        var state = LocalState.initial
        state.tabs = [SavedTab(spaceID: state.spaces[0].id, kind: .web(URL(string: "https://a.example/")!), title: "A"),
                      SavedTab(spaceID: state.spaces[0].id, kind: .web(URL(string: "https://b.example/")!), title: "B")]
        var json = try #require(JSONSerialization.jsonObject(with: JSONEncoder().encode(state)) as? [String: Any])
        var tabs = try #require(json["tabs"] as? [[String: Any]])
        tabs[0]["kind"] = ["somethingNewer": [:]]
        json["tabs"] = tabs
        json["activeSpaceID"] = "gone"

        let restored = try JSONDecoder().decode(LocalState.self, from: JSONSerialization.data(withJSONObject: json))
        #expect(restored.tabs.map(\.title) == ["B"])
        #expect(restored.spaces.map(\.id) == state.spaces.map(\.id))
        #expect(restored.pins.count == state.pins.count)
        #expect(restored.activeSpaceID == state.spaces[0].id)
    }

    @Test func aFileThatCannotBeReadIsKeptAndNeverWrittenOver() throws {
        let name = "aux-state-test-\(UUID().uuidString).json"
        defer { for url in (try? leftovers(of: name)) ?? [] { try? FileManager.default.removeItem(at: url) } }
        let store = StateStore(filename: name)
        try Data("{ not the state".utf8).write(to: file(name))

        #expect(store.load().tabs.isEmpty)
        store.flush(.initial)
        let kept = try leftovers(of: name).filter { $0.lastPathComponent.contains("unreadable") }
        #expect(kept.count == 1)
        #expect(try Data(contentsOf: kept[0]) == Data("{ not the state".utf8))
        // The fresh start saves beside it.
        #expect(FileManager.default.fileExists(atPath: file(name).path(percentEncoded: false)))
    }
}
