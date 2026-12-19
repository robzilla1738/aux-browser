import Testing
@testable import AuxAI

@Suite("Quote check")
struct QuoteCheckTests {
    let source = """
    The Federal Reserve held rates at 4.5% on Wednesday,   citing “sticky” inflation. Officials said they don't expect \
    cuts before the autumn, and several members argued that the labor market remains tight enough to keep pressure on \
    prices through the end of the year according to the minutes released today.
    """

    @Test func findsExactQuoteWithOriginalSpacing() {
        #expect(QuoteCheck.locate("held rates at 4.5% on wednesday, citing \"sticky\"", in: source)
            == "held rates at 4.5% on Wednesday,   citing “sticky")
        #expect(QuoteCheck.locate("they dont expect cuts", in: source) == "they don't expect cuts")
        #expect(QuoteCheck.locate("Rates", in: source) == "rates")
    }

    @Test func toleratesSmallWordingDifferences() {
        let quote = "Officials said they don't expect cuts before autumn, and several members argued that the labor market remains tight enough to keep pressure on prices through the end of this year"
        #expect(QuoteCheck.locate(quote, in: source)
            == "Officials said they don't expect cuts before the autumn, and several members argued that the labor market remains tight enough to keep pressure on prices through the end of the year")
    }

    @Test func rejectsFabricatedQuotes() {
        #expect(QuoteCheck.locate("The Federal Reserve cut rates sharply to fight a looming recession", in: source) == nil)
        #expect(QuoteCheck.locate("rates at 5%", in: source) == nil)
        #expect(QuoteCheck.locate("", in: source) == nil)
    }

    @Test func buildsTextFragments() {
        #expect(QuoteCheck.textFragment(for: "Hello, world - a&b") == "#:~:text=Hello%2C%20world%20%2D%20a%26b")
        #expect(QuoteCheck.textFragment(for: "one two three four five six seven eight nine")
            == "#:~:text=one%20two%20three%20four,six%20seven%20eight%20nine")
        #expect(QuoteCheck.textFragment(for: "café “ok”") == "#:~:text=caf%C3%A9%20%E2%80%9Cok%E2%80%9D")
    }

    @Test func parsesTerminatedQuoteBlock() {
        let answer = """
        Rates held at 4.5% [1]. Inflation is sticky [1][2].

        <quotes>
        [1] "held rates at 4.5%" "citing sticky inflation"
        [2] “labor market remains tight”
        [1] "held rates at 4.5%"
        </quotes>
        """
        let (body, quotes) = QuoteCheck.parseQuotes(answer)
        #expect(body == "Rates held at 4.5% [1]. Inflation is sticky [1][2].")
        #expect(quotes == [1: ["held rates at 4.5%", "citing sticky inflation"], 2: ["labor market remains tight"]])
    }

    @Test func parsesStreamingQuoteBlock() {
        let (body, quotes) = QuoteCheck.parseQuotes("Answer [1].\n<quotes>\n[1] \"first quote\"\n[2] \"still stream")
        #expect(body == "Answer [1].")
        #expect(quotes == [1: ["first quote"]])
        #expect(QuoteCheck.parseQuotes("No quotes here.") == ("No quotes here.", [:]))
    }

    @Test func hidesQuoteBlockWhileStreaming() {
        #expect(QuoteCheck.visibleText("Answer [1].\n<quo") == "Answer [1].")
        #expect(QuoteCheck.visibleText("Answer [1].\n<QUOTES>\n[1] \"x\"") == "Answer [1].")
        #expect(QuoteCheck.visibleText("a < b") == "a < b")
        #expect(QuoteCheck.visibleText("Answer <") == "Answer")
    }
}
