import Foundation
import Testing
@testable import AuxAI

@Suite("Extraction decoding")
struct ExtractionDecodingTests {
    @Test func extractedPageDecodesWithAndWithoutFacts() throws {
        let old = try ExtractedPage(json: #"{"title":"T","url":"https://e.com","text":"Body"}"#)
        #expect(old.facts == nil)
        #expect(old.published == nil)

        let json = #"{"title":"T","url":"https://e.com","text":"Body","facts":"Product: Grinder; 199 USD; In stock","published":"2024-05-01","description":null}"#
        let page = try ExtractedPage(json: json)
        #expect(page.facts == "Product: Grinder; 199 USD; In stock")
        #expect(page.published == "2024-05-01")
        #expect(page.description == nil)
    }

    @Test func searchResultsDecodeSnippets() throws {
        let json = #"[{"title":"A","url":"https://a.com","snippet":"  A summary.  "},{"title":"B","url":"https://b.com","snippet":" "},{"title":"C","url":"https://c.com"}]"#
        let results = try SearchResult.list(json: json)
        #expect(results.map(\.snippet) == ["A summary.", nil, nil])
        #expect(results[0] == SearchResult(title: "A", url: URL(string: "https://a.com")!, snippet: "A summary."))
    }

    @Test func scriptsCarryTheNewFields() {
        #expect(AuxPrompts.pageExtractionScript.contains("application/ld+json"))
        #expect(!AuxPrompts.pageExtractionScript.contains("MAX_ROWS"))
        #expect(AuxPrompts.searchResultExtractionScript.contains("snippet"))
        #expect(AuxPrompts.searchResultExtractionScript.contains("MAX_RESULTS = 20"))
        #expect(AuxPrompts.searchResultExtractionScript(limit: 25).contains("MAX_RESULTS = 25"))
        #expect(AuxPrompts.searchResultExtractionScript(limit: 0).contains("MAX_RESULTS = 1"))
    }
}
