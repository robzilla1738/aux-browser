import AuxAI
import Foundation
import Testing
@testable import Aux

@MainActor
struct SearchSuggestionsTests {
    @Test func distinctBookmarkRoutesAndPortsStaySavedAndSearchable() async {
        let model = AppModel()
        let pages = ["https://audit-670.example/#/sales", "https://audit-670.example/#/staff",
                     "http://localhost:41761/audit-670", "http://localhost:41762/audit-670"].map { URL(string: $0)! }
        for page in pages {
            #expect(!model.isBookmarked(page))
            model.toggleBookmark(url: page, title: "audit-670")
        }
        defer { for page in pages where model.isBookmarked(page) { model.toggleBookmark(url: page, title: "audit-670") } }
        #expect(pages.allSatisfy { model.isBookmarked($0) })
        #expect(AppModel.samePage(URL(string: "https://AUDIT-670.example:443")!, URL(string: "https://audit-670.example/")!))
        let engine = SuggestionEngine(fetch: { _ in [] })
        for query in ["https://audit-670.example/#/sales", "http://localhost:41761/audit-670"] {
            await engine.update(text: query, model: model)
            let shown = engine.items.filter { if case .go = $0 { return true }; return false }
            #expect(shown.count == 1)
            #expect(!engine.items.contains { if case .bookmark = $0 { return true }; return false }, "one destination appears only once")
        }
        for query in ["audit-670.example", "localhost"] {
            await engine.update(text: query, model: model)
            let bookmarks = engine.items.compactMap { item in
                if case .bookmark(let bookmark) = item { return bookmark.url }
                return nil
            }
            #expect(bookmarks.count == 2, "Search keeps both saved destinations")
        }
    }

    @Test func aCompleteAddressStaysInTheLocalSuggestions() async {
        let engine = SuggestionEngine(fetch: { _ in
            Issue.record("A complete address was sent to search suggestions")
            return []
        })
        let url = URL(string: "http://aux-demo.machine.ts.net:8080/docs")!
        await engine.update(text: url.absoluteString, model: AppModel())
        #expect(engine.items.first == .go(url))
        #expect(!engine.items.contains(.search(url.absoluteString)))
    }

    @Test func pairedMacTabsReachSearchAndThePhoneAgentWithoutAuxLink() async throws {
        let model = AppModel()
        model.remote.loadDemo("ready")
        #expect(model.linkTabs.isEmpty)
        let engine = SuggestionEngine(fetch: { _ in [] })
        await engine.update(text: "User Notifications", model: model)
        let tab = try #require(model.macTabs.first { $0.title.contains("User Notifications") })
        #expect(engine.items.contains(.macTab(tab)))

        let tools = PhoneAgentTools(app: model, page: nil)
        let output = await tools.run(AIToolCall(id: "test", name: "list_tabs", arguments: "{}"))
        #expect(output.content.contains("Open on Taylor’s MacBook Pro:"))
        #expect(output.content.contains(tab.url.absoluteString))
    }

    @Test func aLateReplyCannotReplaceTheSuggestionsAfterClear() async {
        let lookup = DelayedSuggestions()
        let engine = SuggestionEngine(fetch: { _ in await lookup.result() })
        let model = AppModel()
        let oldQuery = Task { await engine.update(text: "first query", model: model) }
        await lookup.waitUntilRequested()

        oldQuery.cancel()
        await engine.update(text: "", model: model)
        let recent = engine.items
        await lookup.complete()
        await oldQuery.value

        #expect(engine.items == recent)
        #expect(!engine.items.contains(.search("first query")))
    }

    @Test func editingAPrivateTabKeepsItsSuggestionsInPrivateMode() async throws {
        let model = AppModel()
        let regularURL = URL(string: "http://regular-orchard.example.test/")!
        let privateURL = URL(string: "http://private-orchard.example.test/")!
        let regularID = model.open(regularURL, present: false)
        let privateID = model.open(privateURL, present: false, isPrivate: true)
        defer {
            model.close(privateID)
            model.close(regularID)
        }

        let regular = try #require(model.tab(regularID))
        model.session(for: regular).callbacks.didVisit(regularURL, "Regular orchard")
        let privateTab = try #require(model.tab(privateID))
        model.session(for: privateTab).callbacks.didVisit(privateURL, "Private orchard")

        model.beginSearch(.editing(tabID: privateID))
        let request = try #require(model.search)
        #expect(request.isPrivate)
        let privateEngine = SuggestionEngine(fetch: { _ in
            Issue.record("A private search asked the search engine for suggestions")
            return []
        })
        await privateEngine.update(text: "", model: model, isPrivate: request.isPrivate)
        #expect(privateEngine.items.isEmpty)

        await privateEngine.update(text: "orchard", model: model, isPrivate: request.isPrivate)
        let privateMatch = try #require(model.tab(privateID))
        #expect(privateEngine.items == [.openTab(privateMatch), .search("orchard")])
        #expect(model.omniboxAddress("regular-orchard.example.test", isPrivate: true)?.scheme == "https")
        #expect(model.omniboxAddress("private-orchard.example.test", isPrivate: true)?.scheme == "http")

        let regularEngine = SuggestionEngine(fetch: { _ in [] })
        await regularEngine.update(text: "private orchard", model: model)
        #expect(regularEngine.items == [.search("private orchard")])
        #expect(!model.history.contains { $0.url == privateURL })
    }

    @Test func privateSearchNeverOffersBrowseForMe() {
        #expect(SearchOverlay.browseQuery(for: "compare travel backpacks", isPrivate: true, isListening: false) == nil)
        #expect(SearchOverlay.browseQuery(for: "compare travel backpacks", isPrivate: false, isListening: false) == "compare travel backpacks")
        #expect(SearchOverlay.browseQuery(for: "compare travel backpacks", isPrivate: false, isListening: true) == nil)
    }
}

private actor DelayedSuggestions {
    private var answer: CheckedContinuation<[String], Never>?
    private var waiting: CheckedContinuation<Void, Never>?

    func result() async -> [String] {
        await withCheckedContinuation { continuation in
            answer = continuation
            waiting?.resume()
            waiting = nil
        }
    }

    func waitUntilRequested() async {
        guard answer == nil else { return }
        await withCheckedContinuation { waiting = $0 }
    }

    func complete() {
        answer?.resume(returning: ["old remote result"])
        answer = nil
    }
}
