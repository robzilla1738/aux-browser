import AuxCore
import Foundation
import Testing

struct SharedInboxTests {
    private func scratch() -> UserDefaults {
        let name = "aux-inbox-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defaults.removePersistentDomain(forName: name)
        return defaults
    }

    @Test func drainsItemsOnceInOrderWithOlderLinks() throws {
        let defaults = scratch()
        let directory = FileManager.default.temporaryDirectory.appending(path: "aux-share-\(UUID())")
        defer { try? FileManager.default.removeItem(at: directory) }
        defaults.set(["https://old.example/"], forKey: "inbox.urls")
        let page = SharedItem(action: .ask, url: URL(string: "https://a.example/post")!, title: "Post", text: "Body text", selection: " picked ", prompt: "Summarize this page.")
        try SharedInbox.append(page, to: directory)
        try SharedInbox.append(SharedItem(action: .open, url: URL(string: "https://b.example/")!), to: directory)

        let items = try SharedInbox.drain(from: defaults, in: directory)
        #expect(items.map(\.url?.host) == ["old.example", "a.example", "b.example"])
        #expect(items[1] == page)
        #expect(items[1].page?.text == "Body text")
        #expect(items[1].page?.selection == "picked")
        #expect(try SharedInbox.drain(from: defaults, in: directory).isEmpty)
    }

    @Test(arguments: [
        ("https://x.com/example/status/123?s=46", "https://x.com/example/status/123?s=46"),
        ("A post worth reading:\nhttps://x.com/example/status/123?s=46", "https://x.com/example/status/123?s=46"),
        ("See this (https://twitter.com/example/status/123).", "https://twitter.com/example/status/123"),
        ("https://t.co/abc123", "https://t.co/abc123"),
        ("No link here", nil),
        ("mailto:hello@example.com", nil),
        ("javascript:alert(1)", nil),
    ])
    func findsWebLinksInsideSharedText(text: String, expected: String?) {
        #expect(SharedItem.webURL(in: text)?.absoluteString == expected)
    }

    @Test func aShareThatCannotBeReadNeverHoldsUpTheOthers() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "aux-share-\(UUID())")
        defer { try? FileManager.default.removeItem(at: directory) }
        try SharedInbox.append(SharedItem(action: .open, url: URL(string: "https://a.example/")!), to: directory)
        try Data("not a share".utf8).write(to: directory.appending(path: "broken.json"))

        #expect(try SharedInbox.drain(from: scratch(), in: directory).map(\.url?.host) == ["a.example"])
        #expect(try FileManager.default.contentsOfDirectory(atPath: directory.path(percentEncoded: false)).isEmpty)
    }

    @Test func failedSaveReportsAnError() {
        #expect(throws: SharedInbox.InboxError.self) {
            try SharedInbox.append(SharedItem(action: .open), to: nil)
        }
    }

    @Test func independentWritersKeepEveryShare() async throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "aux-share-\(UUID())")
        defer { try? FileManager.default.removeItem(at: directory) }
        let items = (0..<24).map { SharedItem(action: .open, url: URL(string: "https://example.com/\($0)")!) }
        try await withThrowingTaskGroup(of: Void.self) { group in
            for item in items {
                group.addTask { try SharedInbox.append(item, to: directory) }
            }
            try await group.waitForAll()
        }
        let received = try SharedInbox.drain(from: scratch(), in: directory)
        #expect(Set(received.map(\.id)) == Set(items.map(\.id)))
        #expect(try SharedInbox.drain(from: scratch(), in: directory).isEmpty)
    }

    @Test func captionsDoNotPretendToBePageSnapshots() throws {
        let item = SharedItem(action: .ask, url: URL(string: "https://x.com/example/status/123")!, sharedText: "Check this out")
        #expect(item.page == nil)
        #expect(try JSONDecoder().decode(SharedItem.self, from: JSONEncoder().encode(item)).sharedText == "Check this out")
    }

    @Test func pageNeedsText() {
        #expect(SharedItem(action: .ask, url: URL(string: "https://a.example/")!).page == nil)
        #expect(SharedItem(action: .ask, url: URL(string: "https://a.example/")!, text: "  \n").page == nil)
    }

    @Test func routesAndThemeRoundTrip() throws {
        let defaults = scratch()
        let routesDir = FileManager.default.temporaryDirectory.appending(path: "aux routes \(UUID())", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: routesDir) }

        SharedInbox.appendRoute(URL(string: "aux://listen")!, to: defaults, in: routesDir)
        SharedInbox.appendRoute(URL(string: "aux://new-tab")!, to: defaults, in: routesDir)
        #expect(SharedInbox.drainRoutes(from: defaults, in: routesDir).map(\.host) == ["listen", "new-tab"])
        #expect(SharedInbox.drainRoutes(from: defaults, in: routesDir).isEmpty)

        // Legacy defaults fallback when no shared directory is available, and mixed legacy + file drain.
        SharedInbox.appendRoute(URL(string: "aux://legacy")!, to: defaults, in: nil)
        SharedInbox.appendRoute(URL(string: "aux://atomic")!, to: defaults, in: routesDir)
        #expect(SharedInbox.drainRoutes(from: defaults, in: routesDir).map(\.host) == ["legacy", "atomic"])
        #expect(SharedInbox.drainRoutes(from: defaults, in: routesDir).isEmpty)

        let theme = try #require(ThemePreset.all.first).theme
        SharedInbox.setTheme(theme, in: defaults)
        #expect(SharedInbox.theme(in: defaults) == theme)
    }

    @Test func concurrentRouteWritersKeepEveryRoute() async {
        let defaults = scratch()
        let routesDir = FileManager.default.temporaryDirectory.appending(path: "aux-routes-\(UUID())", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: routesDir) }

        let urls = (0..<24).map { URL(string: "aux://open?id=\($0)")! }
        await withTaskGroup(of: Void.self) { group in
            for url in urls {
                group.addTask { SharedInbox.appendRoute(url, to: nil, in: routesDir) }
            }
        }
        let drained = SharedInbox.drainRoutes(from: defaults, in: routesDir)
        #expect(Set(drained) == Set(urls))
        #expect(SharedInbox.drainRoutes(from: defaults, in: routesDir).isEmpty)
    }

    @Test func unreadableShareDoesNotLoseValidSharesOrDeleteUnreadableFile() throws {
        let directory = FileManager.default.temporaryDirectory.appending(path: "aux share \(UUID())", directoryHint: .isDirectory)
        defer { try? FileManager.default.removeItem(at: directory) }

        let valid = SharedItem(action: .open, url: URL(string: "https://keep.example/")!)
        try SharedInbox.append(valid, to: directory)
        // A subdirectory with a `.json` suffix fails `Data(contentsOf:)` as a read error without being corrupt JSON.
        let unreadable = directory.appending(path: "locked.json", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: unreadable, withIntermediateDirectories: true)

        let drained = try SharedInbox.drain(from: scratch(), in: directory)
        #expect(drained == [valid])
        #expect(FileManager.default.fileExists(atPath: unreadable.path(percentEncoded: false)))
    }
}
