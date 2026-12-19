import Foundation
import Testing
@testable import AuxCore

@Suite("Visible-range diff syntax highlighter")
struct DiffSyntaxHighlighterTests {
    @Test func languageDetectionMatchesCommonSourceExtensionsAndSpecialFiles() {
        #expect(DiffSyntaxLanguage.detect(fileName: "App/Aux/Remote/MacHome.swift") == .swift)
        #expect(DiffSyntaxLanguage.detect(fileName: "src/components/DiffRenderer.tsx") == .typescript)
        #expect(DiffSyntaxLanguage.detect(fileName: "scripts/build.mjs") == .javascript)
        #expect(DiffSyntaxLanguage.detect(fileName: "agent/runner.py") == .python)
        #expect(DiffSyntaxLanguage.detect(fileName: "crates/vt/src/lib.rs") == .rust)
        #expect(DiffSyntaxLanguage.detect(fileName: "cmd/server/main.go") == .go)
        #expect(DiffSyntaxLanguage.detect(fileName: "App/Aux/Design/Shaders.metal") == .cFamily)
        #expect(DiffSyntaxLanguage.detect(fileName: "package.json") == .json)
        #expect(DiffSyntaxLanguage.detect(fileName: "project.yml") == .yaml)
        #expect(DiffSyntaxLanguage.detect(fileName: "Dockerfile") == .shell)
        #expect(DiffSyntaxLanguage.detect(fileName: "README.md") == .markdown)
        #expect(DiffSyntaxLanguage.detect(fileName: "notes.unknown") == .plain)
    }

    @Test func layoutParsesHunkLineNumbersStripsSharedMarginAndPreservesRawIndentOnCopy() {
        let layout = DiffLayout(lines: [
            .hunk("@@ -41,4 +41,5 @@ struct MacHome: View {"),
            .context("        let x = 1"),
            .removed("        let old = true"),
            .added("        let next = false"),
            .added("            let nested = 2"),
            .context("        return x"),
        ])

        #expect(layout.leadingMargin == 8)
        #expect(layout.addedCount == 2)
        #expect(layout.removedCount == 1)
        #expect(layout.rows.count == 6)

        #expect(layout.rows[0].kind == .hunk)
        #expect(layout.rows[0].displayText == "@@ -41,4 +41,5 @@")
        #expect(layout.rows[0].hunkContext == "struct MacHome: View {")

        #expect(layout.rows[1].oldLineNumber == 41)
        #expect(layout.rows[1].newLineNumber == 41)
        #expect(layout.rows[1].displayText == "let x = 1")

        #expect(layout.rows[2].oldLineNumber == 42)
        #expect(layout.rows[2].newLineNumber == nil)
        #expect(layout.rows[2].pairedRowIndex == 3)

        #expect(layout.rows[3].oldLineNumber == nil)
        #expect(layout.rows[3].newLineNumber == 42)
        #expect(layout.rows[3].pairedRowIndex == 2)

        #expect(layout.rows[4].newLineNumber == 43)
        #expect(layout.rows[4].displayText == "    let nested = 2")

        #expect(layout.rows[5].oldLineNumber == 43)
        #expect(layout.rows[5].newLineNumber == 44)

        // Copying selected lines omits hunk headers and preserves original indentation.
        let copied = layout.selectedCodeText(in: 0...4)
        #expect(copied == "        let x = 1\n        let old = true\n        let next = false\n            let nested = 2")
    }

    @Test func swiftAndJSONTokenizationIdentifiesKeywordsAttributesTypesStringsNumbersAndComments() {
        let line = #"@MainActor func load(count: Int = 42) -> String { return "ok" } // note"#
        let result = DiffSyntaxTokenizer.tokenize(line, language: .swift)
        func text(of token: DiffToken) -> String { (line as NSString).substring(with: token.range) }

        #expect(result.tokens.contains { text(of: $0) == "@MainActor" && $0.kind == .attribute })
        #expect(result.tokens.contains { text(of: $0) == "func" && $0.kind == .keyword })
        #expect(result.tokens.contains { text(of: $0) == "load" && $0.kind == .function })
        #expect(result.tokens.contains { text(of: $0) == "Int" && $0.kind == .type })
        #expect(result.tokens.contains { text(of: $0) == "42" && $0.kind == .number })
        #expect(result.tokens.contains { text(of: $0) == "String" && $0.kind == .type })
        #expect(result.tokens.contains { text(of: $0) == "return" && $0.kind == .keyword })
        #expect(result.tokens.contains { text(of: $0) == #""ok""# && $0.kind == .string })
        #expect(result.tokens.contains { text(of: $0) == "// note" && $0.kind == .comment })

        let jsonLine = #"  "hostName": "Mac Studio", "online": true, "port": 21530"#
        let json = DiffSyntaxTokenizer.tokenize(jsonLine, language: .json)
        func jsonText(of token: DiffToken) -> String { (jsonLine as NSString).substring(with: token.range) }
        #expect(json.tokens.contains { jsonText(of: $0) == #""hostName""# && $0.kind == .property })
        #expect(json.tokens.contains { jsonText(of: $0) == #""Mac Studio""# && $0.kind == .string })
        #expect(json.tokens.contains { jsonText(of: $0) == "true" && $0.kind == .keyword })
        #expect(json.tokens.contains { jsonText(of: $0) == "21530" && $0.kind == .number })
    }

    @Test func visibleRangeHighlighterTokenizesStrictlyVisibleRowsOnTenThousandLineDiff() {
        var lines: [DiffLayout.InputLine] = [.hunk("@@ -1,10000 +1,10000 @@")]
        lines.reserveCapacity(10_001)
        for index in 0..<10_000 {
            let text = "    let value\(index): Int = computeScore(item: \"entry-\(index)\", weight: \(index % 100))"
            lines.append(index % 5 == 0 ? .added(text) : .context(text))
        }

        let start = ContinuousClock.now
        let layout = DiffLayout(lines: lines)
        let highlighter = VisibleRangeDiffHighlighter(layout: layout, language: .swift, capacity: 128)
        // Zero lines tokenized upfront.
        #expect(highlighter.tokenizedRowCount == 0)

        // Simulate viewport displaying rows 500..<540.
        highlighter.prefetch(rows: 500..<540)
        let afterVisible = highlighter.tokenizedRowCount
        #expect(afterVisible == 40)

        // Reading those same visible rows hits cache with zero extra tokenizations.
        for row in 500..<540 {
            #expect(!highlighter.tokens(forRow: row).isEmpty)
        }
        #expect(highlighter.tokenizedRowCount == 40)

        // Scrolling down to 8_000..<8_030 tokenizes only those 30 new rows.
        highlighter.prefetch(rows: 8_000..<8_030)
        #expect(highlighter.tokenizedRowCount == 70)

        let elapsed = ContinuousClock.now - start
        #expect(elapsed < .seconds(2))
    }

    @Test func multiLineBlockCommentsAndIntraLineEmphasisWorkAcrossHunks() {
        let layout = DiffLayout(lines: [
            .hunk("@@ -10,5 +10,5 @@"),
            .context("/* leading doc"),
            .context("   continued comment */"),
            .removed("let timeout = 30"),
            .added("let timeout = 2"),
        ])
        let highlighter = VisibleRangeDiffHighlighter(layout: layout, language: .swift)
        let continuedTokens = highlighter.tokens(forRow: 2)
        #expect(continuedTokens.count == 1 && continuedTokens[0].kind == .comment)

        let oldRange = highlighter.intraLineRange(forRow: 3)
        let newRange = highlighter.intraLineRange(forRow: 4)
        #expect(oldRange == NSRange(location: 14, length: 2))
        #expect(newRange == NSRange(location: 14, length: 1))
    }

    @Test func rustLifetimesAreNotParsedAsStringsAndCharLiteralsRemainStrings() {
        let line = #"pub fn parse<'a, 'static>(input: &'a str) -> char { return '\n'; }"#
        let result = DiffSyntaxTokenizer.tokenize(line, language: .rust)
        func text(of token: DiffToken) -> String { (line as NSString).substring(with: token.range) }

        #expect(result.tokens.contains { text(of: $0) == "pub" && $0.kind == .keyword })
        #expect(result.tokens.contains { text(of: $0) == "fn" && $0.kind == .keyword })
        #expect(result.tokens.contains { text(of: $0) == "'a" && $0.kind == .attribute })
        #expect(result.tokens.contains { text(of: $0) == "'static" && $0.kind == .attribute })
        #expect(result.tokens.contains { text(of: $0) == "return" && $0.kind == .keyword })
        #expect(result.tokens.contains { text(of: $0) == "'\\n'" && $0.kind == .string })
        // Lifetimes must never swallow the rest of the line into a giant string token.
        #expect(!result.tokens.contains { $0.kind == .string && $0.length > 6 })
    }

    @Test func prefetchSkipsRemovedBlockCommentOpenersSoAddedCodeStaysCode() {
        let layout = DiffLayout(lines: [
            .hunk("@@ -1,3 +1,3 @@"),
            .removed("/* old unclosed comment"),
            .added("let active = 42"),
            .context("return active"),
        ])
        let highlighter = VisibleRangeDiffHighlighter(layout: layout, language: .swift)
        highlighter.prefetch(rows: 0..<layout.rows.count)

        let addedTokens = highlighter.tokens(forRow: 2)
        #expect(addedTokens.contains { $0.kind == .keyword })
        #expect(addedTokens.contains { $0.kind == .number })
        #expect(!addedTokens.contains { $0.kind == .comment })

        let nextTokens = highlighter.tokens(forRow: 3)
        #expect(nextTokens.contains { $0.kind == .keyword })
        #expect(!nextTokens.contains { $0.kind == .comment })
    }
}
