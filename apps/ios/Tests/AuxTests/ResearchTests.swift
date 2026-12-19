import AuxAI
import AuxCore
import Foundation
import Testing
@testable import Aux

@MainActor
struct ResearchTests {
    private func result(_ url: String) -> SearchResult {
        SearchResult(title: url, url: URL(string: url)!)
    }

    @Test func pagesFoundByMoreSearchesRankFirst() {
        let ranked = Research.ranked([
            [result("https://a.com/x"), result("https://b.com/y"), result("https://c.com/z")],
            [result("https://www.c.com/z/"), result("https://d.com/w")],
        ], limit: 3)
        #expect(ranked.map(\.url.absoluteString) == ["https://c.com/z", "https://a.com/x", "https://b.com/y"])
    }

    @Test func unmatchedQuotesKeepTheirCitationAndMatchedOnesLinkToTheQuote() throws {
        let sources = [
            AuxPrompts.Source(index: 1, title: "Apple", url: URL(string: "https://apple.com/mac-mini#top")!, text: "The Mac mini starts at $599 with the M4 chip."),
            AuxPrompts.Source(index: 2, title: "Blog", url: URL(string: "https://blog.example/mini")!, text: "A small computer for the desk."),
        ]
        let raw = """
        It starts at $599 [1]. It comes in blue [2].
        <quotes>
        [1] "starts at $599 with the M4 chip"
        [2] "available in bright blue"
        </quotes>
        """
        let (answer, citations) = Research.verified(raw, sources: sources)
        #expect(answer == "It starts at $599 [1]. It comes in blue [2].")
        let citation = try #require(citations.first)
        #expect(citations.count == 2)
        #expect(citation.url.absoluteString.hasPrefix("https://apple.com/mac-mini#:~:text="))
        #expect(citations[1].url.absoluteString == "https://blog.example/mini")
    }

    @Test func duckDuckGoResultsKeepTheirSnippets() {
        let html = """
        <div class="result"><h2><a class="result__a" href="https://a.com/1">One</a></h2><a class="result__snippet" href="https://a.com/1">The <b>first</b> &amp; best.</a></div>
        <div class="result"><h2><a class="result__a" href="https://b.com/2">Two</a></h2></div>
        """
        let results = HeadlessReader.parseDuckDuckGo(html)
        #expect(results.map(\.snippet) == ["The first & best.", nil])
    }

    @Test func browseDestinationPrefersVerifiedQuoteFragmentURL() {
        let raw = URL(string: "https://apple.com/mac-mini")!
        let quoted = URL(string: "https://apple.com/mac-mini#:~:text=starts%20at%20%24599")!
        let fallback = URL(string: "https://blog.example/mini")!
        let sources = [
            BrowseRun.Source(id: 1, title: "Apple", url: raw),
            BrowseRun.Source(id: 2, title: "Blog", url: fallback),
        ]
        let citations = [Citation(id: 1, title: "Apple", url: quoted)]
        #expect(BrowsePage.destinationURL(for: 1, citations: citations, sources: sources) == quoted)
        #expect(BrowsePage.destinationURL(for: 2, citations: citations, sources: sources) == fallback)
    }

    @Test func researchTimeoutCancelsUnderlyingTask() async {
        actor CancelState {
            var cancelled = false
            func markCancelled() { cancelled = true }
        }
        let state = CancelState()
        let task = Task<String, Never> {
            do {
                try await Task.sleep(for: .seconds(5))
                return "late"
            } catch {
                await state.markCancelled()
                return "cancelled"
            }
        }
        let value = await Research.value(of: task, within: .milliseconds(40))
        #expect(value == nil)
        try? await Task.sleep(for: .milliseconds(40))
        #expect(await state.cancelled == true)
    }

    @Test func headlessBackgroundFetchValidatesStatusGuardsPdfAndDecodesEntities() throws {
        let url = URL(string: "https://example.com/article")!
        let notFound = try #require(HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: ["Content-Type": "text/html"]))
        #expect(HeadlessReader.parseHTTPResponse(data: Data("<html><body>404</body></html>".utf8), response: notFound, fallbackURL: url) == nil)

        let ok = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "text/html; charset=utf-8"]))
        let html = "<html><head><title>Mac &amp; iPad &#8212; Guide</title></head><body><!-- hidden --><script>var x=1;</script><p>Hello&#x2019;s &quot;world&quot;.</p></body></html>"
        let parsed = try #require(HeadlessReader.parseHTTPResponse(data: Data(html.utf8), response: ok, fallbackURL: url))
        #expect(!parsed.isPDF)
        #expect(parsed.page.title == "Mac & iPad — Guide")
        #expect(parsed.page.text.contains("Hello’s \"world\"."))
        #expect(!parsed.page.text.contains("var x=1"))
        #expect(!parsed.page.text.contains("hidden"))

        // Binary PDF without valid PDF structure must NOT be corrupted as Latin-1 HTML text.
        let pdfResponse = try #require(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/pdf"]))
        let binaryPdf = Data("%PDF-1.7\n\u{00FF}\u{00FE}binary".utf8)
        #expect(HeadlessReader.parseHTTPResponse(data: binaryPdf, response: pdfResponse, fallbackURL: url) == nil)

        #expect(AuxPrompts.searchResultExtractionScript(limit: 20).contains("20"))
    }

    @Test func deepResearchDeduplicatesFollowUpsBeforeSlicingAndScalesBudget() {
        let seen = Set([
            HeadlessReader.key(URL(string: "https://www.example.com/a/")!),
            HeadlessReader.key(URL(string: "https://example.com/b#top")!),
        ])
        let lists = [[
            result("https://example.com/a"),
            result("https://www.example.com/b"),
            result("https://example.com/c"),
            result("https://example.com/d"),
            result("https://example.com/e"),
        ]]
        let picked = BrowseRun.unseenFollowUpCandidates(from: lists, knownKeys: seen, limit: 3)
        #expect(picked.map { $0.url.absoluteString } == ["https://example.com/c", "https://example.com/d", "https://example.com/e"])

        let smallBudget = BrowseRun.gapSummaryBudget(for: .onDevice, sourceCount: 6)
        let largeBudget = BrowseRun.gapSummaryBudget(for: AIModelChoice(provider: .anthropic, modelID: "claude-sonnet-4-6"), sourceCount: 6)
        #expect(largeBudget > smallBudget)
    }
}
