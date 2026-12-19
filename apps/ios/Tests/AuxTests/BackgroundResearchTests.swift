import AuxCore
import Foundation
import Testing
@testable import Aux

@MainActor
@Test func duckDuckGoHTMLResultsParseWithoutAWebView() {
    let html = """
    <div class="result"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.seriouseats.com%2Fgrinders&amp;rut=abc">Best <b>Grinders</b> &amp; More</a></h2></div>
    <div class="result"><h2><a rel="nofollow" class="result__a" href="https://example.com/direct">Direct</a></h2></div>
    <div class="result"><h2><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad</a></h2></div>
    """
    let results = HeadlessReader.parseDuckDuckGo(html)
    #expect(results.map(\.url.absoluteString) == ["https://www.seriouseats.com/grinders", "https://example.com/direct"])
    #expect(results.first?.title == "Best Grinders & More")
}
