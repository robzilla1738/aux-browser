import AuxAI
import AuxRemote
import Foundation
import Testing
@testable import Aux

@MainActor
struct MacBookmarksTests {
    @Test func cachePersistsOfflineByAccountAndHostAndClearsCleanly() async {
        let dir = FileManager.default.temporaryDirectory.appending(path: "aux-bookmarks-cache-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let cache = MacBookmarksCache(file: dir.appending(path: "MacBookmarks.json"))

        let snapshot = RemoteBookmarksSnapshot(exportRevision: 5, spaces: RemoteDemo.bookmarkSpaces, canWrite: true)
        let savedAt = Date(timeIntervalSince1970: 1_765_000_000)
        await cache.save(snapshot, syncedAt: savedAt, account: "u1", host: "h1")
        await cache.save(snapshot, syncedAt: savedAt, account: RemoteControl.localAccount, host: "local-h2")

        // A fresh cache instance reading from disk restores the exact snapshot without any TTL expiry.
        let reloaded = MacBookmarksCache(file: dir.appending(path: "MacBookmarks.json"))
        let entry1 = await reloaded.load(account: "u1", host: "h1")
        #expect(entry1?.snapshot == snapshot)
        #expect(entry1?.syncedAt == savedAt)

        // Clearing the cloud account keeps local-only pairings intact.
        await reloaded.clear(account: "u1")
        #expect(await reloaded.load(account: "u1", host: "h1") == nil)
        #expect(await reloaded.load(account: RemoteControl.localAccount, host: "local-h2")?.snapshot == snapshot)

        // Clearing a specific host removes it from disk too.
        await reloaded.clear(host: "local-h2")
        #expect(await reloaded.load(account: RemoteControl.localAccount, host: "local-h2") == nil)
    }

    @Test func syncedMacBookmarksReachSearchAndAgentAndStayOutOfPrivateSearch() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        #expect(model.macBookmarkSpaces.count == 2)
        #expect(model.canSaveBookmarksToMac)

        // Regular omnibox search surfaces nested Mac Space bookmarks.
        let engine = SuggestionEngine(fetch: { _ in [] })
        await engine.update(text: "SwiftUI Documentation", model: model, isPrivate: false)
        let swiftBookmark = try #require(model.macBookmarks.first { $0.title == "SwiftUI Documentation" })
        #expect(swiftBookmark.locationLabel == "Work · Engineering / iOS")
        #expect(engine.items.contains(.macBookmark(swiftBookmark)))

        // Private browsing never leaks Mac bookmarks into omnibox suggestions.
        let privateEngine = SuggestionEngine(fetch: { _ in [] })
        await privateEngine.update(text: "SwiftUI Documentation", model: model, isPrivate: true)
        #expect(!privateEngine.items.contains {
            if case .macBookmark = $0 { return true }
            return false
        })

        // Phone agent `search_history` finds synced Mac bookmarks with Space & folder context.
        let tools = PhoneAgentTools(app: model, page: nil)
        let output = await tools.run(AIToolCall(id: "bm-1", name: "search_history", arguments: #"{"query":"Daring Fireball"}"#))
        #expect(output.content.contains("Daring Fireball"))
        #expect(output.content.contains("Mac · Personal · Reading"))
    }

    @Test func demoMacBookmarkMutationsUpdateTreeInPlace() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        let workID = try #require(model.macBookmarkSpaces.first { $0.name == "Work" }?.id)

        try await model.remote.addMacBookmarkFolder(spaceID: workID, root: .space, title: "Specs")
        let specsFolder = try #require(model.macBookmarkSpaces.first { $0.id == workID }?.space.first { $0.title == "Specs" })
        #expect(specsFolder.isFolder)

        try await model.remote.addMacBookmark(
            spaceID: workID,
            root: .space,
            parentID: specsFolder.id,
            title: "Sync Design",
            url: URL(string: "https://docs.withaux.com/sync")!
        )
        let added = try #require(model.macBookmarks.first { $0.title == "Sync Design" })
        #expect(added.locationLabel == "Work · Specs")

        try await model.remote.renameMacBookmark(added.node, to: "Organization Sync")
        #expect(model.macBookmarks.contains { $0.title == "Organization Sync" })

        try await model.remote.removeMacBookmark(specsFolder)
        #expect(!model.macBookmarks.contains { $0.title == "Organization Sync" })
    }

    @Test func demoComputerPlaybooksListAndForget() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        let initial = try await model.remote.computerPlaybooks()
        #expect(initial.count == 2)
        let first = try #require(initial.first)
        try await model.remote.forgetComputerPlaybook(first.id)
        let remaining = try await model.remote.computerPlaybooks()
        #expect(remaining.count == 1)
        #expect(!remaining.contains { $0.id == first.id })
    }
}
