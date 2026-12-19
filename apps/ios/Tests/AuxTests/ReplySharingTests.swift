import AuxCore
import Foundation
import Testing
import UIKit
@testable import Aux

/// Copy and Share hand on a reply as clean text and as formatted text, never as raw Markdown.
@MainActor
struct ReplySharingTests {
    private let reply = ShareableReply(markdown: """
        **The Baratza Encore ESP** is the pick. [1]

        ## Worth a look
        - **Fellow Opus:** the quietest. [2]
        - Run `brew install` first.

        > Good beans matter.
        """, title: "Espresso grinders", citations: [
            Citation(id: 1, title: "nytimes.com", url: URL(string: "https://www.nytimes.com/wirecutter/")!),
            Citation(id: 2, title: "seriouseats.com", url: URL(string: "https://www.seriouseats.com/")!),
        ])

    @Test func plainTextDropsTheMarkdownAndListsTheSources() {
        #expect(reply.plainText == """
            The Baratza Encore ESP is the pick. [1]

            Worth a look

            • Fellow Opus: the quietest. [2]
            • Run brew install first.

            “Good beans matter.”

            Sources
            [1] nytimes.com: https://www.nytimes.com/wirecutter/
            [2] seriouseats.com: https://www.seriouseats.com/
            """)
    }

    @Test func copyKeepsFormattingForAppsThatTakeIt() throws {
        let item = reply.pasteboardItem
        #expect(item["public.utf8-plain-text"] as? String == reply.plainText)
        let rtf = try #require(item["public.rtf"] as? Data)
        let text = try NSAttributedString(data: rtf, options: [.documentType: NSAttributedString.DocumentType.rtf], documentAttributes: nil)
        #expect(text.string.contains("The Baratza Encore ESP is the pick."))
        #expect(!text.string.contains("**"))
        let bold = text.attribute(.font, at: 0, effectiveRange: nil) as? UIFont
        #expect(bold?.fontDescriptor.symbolicTraits.contains(.traitBold) == true)
    }

    @Test func plainTextPreservesInlineLinksAndWrapsMultiLineBlockquotesOnce() {
        let markdown = """
            Read [Apple Newsroom](https://apple.com/newsroom) or https://example.com directly.

            + First plus item
            + Second plus item

            > Line one of quote
            > Line two of quote
            """
        let shared = ShareableReply(markdown: markdown, title: "Test", citations: [])
        #expect(shared.plainText.contains("Apple Newsroom (https://apple.com/newsroom)"))
        #expect(shared.plainText.contains("https://example.com"))
        #expect(!shared.plainText.contains("https://example.com (https://example.com)"))
        #expect(shared.plainText.contains("• First plus item"))
        #expect(shared.plainText.contains("• Second plus item"))
        #expect(shared.plainText.contains("“Line one of quote\nLine two of quote”"))
    }

    @Test func markdownParsingHandlesMultiCitationsShortTableSeparatorsEmptyCellsPlusBulletsAndGroupedQuotes() throws {
        let parsed = try AttributedString(markdown: "See [1, 2] and [1][2].")
        let cited = Markdown.citationLinks(in: parsed, cited: [1, 2])
        let links = cited.runs.compactMap { $0.link?.absoluteString }
        #expect(links == ["aux-cite://1", "aux-cite://2", "aux-cite://1", "aux-cite://2"])

        let tableMarkdown = """
            Name | Notes
            - | --
            Alpha |
            Beta | Ready
            """
        let narrowed = Markdown.narrowTables(tableMarkdown)
        #expect(narrowed.contains("### Alpha"))
        #expect(narrowed.contains("### Beta"))
        #expect(narrowed.contains("- **Notes:** Ready"))

        let blocks = MarkdownText.Block.parse("""
            + Plus one
            + Plus two

            > Quoted line 1
            > Quoted line 2
            """)
        #expect(blocks == [
            .bullet("Plus one", marker: "•", depth: 0),
            .bullet("Plus two", marker: "•", depth: 0),
            .quote("Quoted line 1\nQuoted line 2"),
        ])
    }
}
