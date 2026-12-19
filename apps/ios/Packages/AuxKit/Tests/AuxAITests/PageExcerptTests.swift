import Testing
@testable import AuxAI

@Suite("Page excerpts")
struct PageExcerptTests {
    static func filler(_ section: Int) -> String {
        (0..<6).map { "Part \(section)-\($0) covers gardening, compost, soil moisture and the weather in some depth." }.joined(separator: " ")
    }

    static let page: String = {
        var lines = ["# Acme Cloud guide", "Acme Cloud hosts small web apps for teams."]
        for section in 1...30 {
            lines.append("## Section \(section)")
            lines.append(section == 24 ? "Pricing: the Pro plan costs $49 per month, billed yearly." : filler(section))
        }
        return lines.joined(separator: "\n")
    }()

    @Test func returnsShortTextUnchanged() {
        #expect(PageExcerpt.focus("Short page.", on: "anything", budget: 100) == "Short page.")
    }

    @Test func keepsFarDownMatchWithinBudget() {
        let excerpt = PageExcerpt.focus(Self.page, on: "How much does the Pro plan cost?", budget: 2_000)
        #expect(excerpt.count <= 2_000)
        #expect(excerpt.hasPrefix("Outline: Acme Cloud guide / Section 1 / Section 2"))
        #expect(excerpt.contains("Acme Cloud hosts small web apps"))
        #expect(excerpt.contains("## Section 24\nPricing: the Pro plan costs $49 per month"))
        #expect(excerpt.contains(PageExcerpt.gap))
        #expect(excerpt == PageExcerpt.focus(Self.page, on: "How much does the Pro plan cost?", budget: 2_000))
    }

    @Test func keepsChunksInPageOrder() throws {
        var lines = ["# Trip notes", "Intro about the trip."]
        for section in 1...20 {
            lines.append("## Day \(section)")
            switch section {
            case 4: lines.append("We visited the lighthouse at dawn.")
            case 17: lines.append("The lighthouse museum closes at 5pm.")
            default: lines.append(Self.filler(section))
            }
        }
        let excerpt = PageExcerpt.focus(lines.joined(separator: "\n"), on: "lighthouse", budget: 2_200)
        let dawn = try #require(excerpt.range(of: "lighthouse at dawn"))
        let museum = try #require(excerpt.range(of: "lighthouse museum"))
        #expect(excerpt.count <= 2_200)
        #expect(dawn.lowerBound < museum.lowerBound)
        #expect(excerpt.contains("Intro about the trip."))
    }

    @Test func splitsLongSingleLinePages() {
        let text = (0..<200).map { $0 == 150 ? "The warranty lasts three years." : "Filler sentence number \($0) about nothing." }.joined(separator: " ")
        let excerpt = PageExcerpt.focus(text, on: "warranty length", budget: 1_200)
        #expect(excerpt.count <= 1_200)
        #expect(excerpt.contains("The warranty lasts three years."))
        #expect(!excerpt.hasPrefix("Outline:"))
    }

    @Test func blankQueryKeepsTheStart() {
        let excerpt = PageExcerpt.focus(Self.page, on: "  the ", budget: 300)
        #expect(excerpt.count <= 300)
        #expect(excerpt.hasPrefix("# Acme Cloud guide"))
        #expect(excerpt.hasSuffix(" […]"))
    }

    @Test func stemsCommonSuffixes() {
        #expect(PageExcerpt.tokens("Prices priced pricing") == ["pric", "pric", "pric"])
        #expect(PageExcerpt.tokens("What are the boxes and studies?") == ["box", "study"])
    }

    @Test func focusesCJKAndUnicodePagesAccurately() {
        var lines = ["# クラウドガイド", "チーム向けの小さなウェブアプリをホストするサービスです。"]
        for section in 1...30 {
            lines.append("## セクション\(section)")
            if section == 24 {
                lines.append("料金プラン：プロプランは月額4900円で、年払いで割引があります。")
            } else {
                lines.append(String(repeating: "セクション\(section)ではガーデニングや土壌の湿度、天気予報について詳しく説明しています。", count: 5))
            }
        }
        let excerpt = PageExcerpt.focus(lines.joined(separator: "\n"), on: "プロプランの料金はいくらですか？", budget: 1_200)
        #expect(excerpt.count <= 1_200)
        #expect(excerpt.contains("プロプランは月額4900円"))

        // Unicode Latin/Cyrillic words remain intact without corrupting non-ASCII letters.
        let unicodeTokens = PageExcerpt.tokens("Café naïve résumé Москва 4900円")
        #expect(unicodeTokens.contains("café"))
        #expect(unicodeTokens.contains("naïve"))
        #expect(unicodeTokens.contains("москва"))
        #expect(unicodeTokens.contains("4900"))
        #expect(unicodeTokens.contains("円"))
    }
}
