import Foundation
import Testing
import WebKit
@testable import Aux

/// Times the parts of an agent run that don't depend on the model: reading pages and driving a
/// shop. Each test prints `[bench] name ms` lines; compare them across changes.
@MainActor
@Suite(.serialized)
struct AgentBenchTests {
    static func server() async throws -> FixtureServer {
        let server = try FixtureServer(route: Fixtures.route)
        try await server.start()
        return server
    }

    static func report(_ name: String, _ duration: Duration) {
        let ms = Int(duration.components.seconds * 1_000 + duration.components.attoseconds / 1_000_000_000_000_000)
        print("[bench] \(name) \(ms) ms")
    }

    /// Measures the copy-on-write append in renderRemote separately from Markdown and SwiftUI layout.
    @Test func combiningSettledHistoryWithALiveReply() {
        for count in [16, 200, 2_000] {
            let history = (0..<count).map { DisplayMessage(id: "settled-\($0)", role: .assistant, text: "Settled reply \($0)") }
            var shown: [DisplayMessage] = []
            let elapsed = ContinuousClock().measure {
                for tick in 0..<120 {
                    var combined = history
                    combined.append(DisplayMessage(id: "live", role: .assistant, text: String(repeating: "A", count: tick)))
                    shown = combined
                    withExtendedLifetime(shown) {}
                }
            }
            Self.report("remote.combine.\(count).120ticks", elapsed)
            #expect(shown.count == count + 1 && shown.last?.id == "live" && shown.first?.id == "settled-0")
        }
    }

    /// A run warms the reader pool before it reads (Runs.swift). On a just-booted simulator WebKit's first
    /// process launch alone can outlast a read's deadline, so the bench starts from the same warm pool.
    static func warmReaders() async throws {
        ReaderPool.shared.warm()
        let view = ReaderPool.shared.take()
        defer { ReaderPool.shared.give(view) }
        for _ in 0..<600 {
            if (try? await view.evaluateJavaScript("1")) != nil { return }
            try await Task.sleep(for: .milliseconds(100))
        }
    }

    @Test func readsArticlesQuickly() async throws {
        let server = try await Self.server()
        defer { server.stop() }
        try await Self.warmReaders()
        let reader = HeadlessReader()
        let clock = ContinuousClock()

        var start = clock.now
        let first = await reader.text(of: server.base.appending(path: "article/1"))
        Self.report("read.single", clock.now - start)
        #expect(first?.contains("ANSWER-1") == true)

        start = clock.now
        async let a = reader.text(of: server.base.appending(path: "article/2"))
        async let b = reader.text(of: server.base.appending(path: "article/3"))
        async let c = reader.text(of: server.base.appending(path: "article/4"))
        let texts = await [a, b, c]
        Self.report("read.parallel3", clock.now - start)
        for (offset, text) in texts.enumerated() { #expect(text?.contains("ANSWER-\(offset + 2)") == true) }

        start = clock.now
        let spa = await reader.text(of: server.base.appending(path: "spa/1"))
        Self.report("read.spa", clock.now - start)
        #expect(spa?.contains("SPA-1") == true)
    }

    @Test func drivesAShopQuickly() async throws {
        let server = try await Self.server()
        defer { server.stop() }
        let session = TabSession(tab: SavedTab(spaceID: "bench", kind: .web(server.base.appending(path: "shop"))))
        let webView = session.makeWebView()
        webView.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        // Off screen, WebKit throttles the page's timers, which the agent never sees in a real tab.
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = webView.frame
        window.addSubview(webView)
        window.isHidden = false
        defer { window.isHidden = true }
        let driver = PageDriver(session: session)
        let clock = ContinuousClock()
        let start = clock.now

        func ref(_ label: String, in state: String) throws -> Int {
            let line = try #require(state.split(separator: "\n").first { $0.contains(label) && $0.hasPrefix("[") })
            let match = try #require(line.firstMatch(of: /^\[(\d+)\]/))
            return try #require(Int(match.output.1))
        }

        var mark = clock.now
        let before = session.navigationsStarted
        webView.load(URLRequest(url: server.base.appending(path: "shop")))
        try await settle { session.navigationsStarted > before }
        try #require(await driver.settle(since: before, expectNavigation: true))
        var state = try await driver.snapshot()
        Self.report("drive.open", clock.now - mark)

        mark = clock.now
        try await driver.act("type", ["ref": try ref("Search the shop", in: state), "text": "airpods", "submit": true], expectNavigation: true)
        state = try await driver.snapshot()
        Self.report("drive.search", clock.now - mark)
        #expect(state.contains("Results for airpods"))

        mark = clock.now
        try await driver.act("click", ["ref": try ref("\"AirPods Pro (2nd generation)\"", in: state)])
        state = try await driver.snapshot()
        Self.report("drive.product", clock.now - mark)
        #expect(state.contains("Add to Cart"))

        mark = clock.now
        try await driver.act("click", ["ref": try ref("\"Add to Cart\"", in: state)])
        state = try await driver.snapshot()
        Self.report("drive.addToCart", clock.now - mark)
        #expect(state.contains("Added to cart"))
        #expect(state.contains("Cart (1)"))

        Self.report("drive.total", clock.now - start)
    }

    /// A checkout whose Continue waits on a field far above it: the state has to say what's missing.
    @Test func drivesACheckoutInOrder() async throws {
        let server = try await Self.server()
        defer { server.stop() }
        let checkoutURL = server.base.appending(path: "checkout")
        let session = TabSession(tab: SavedTab(spaceID: "bench", kind: .web(checkoutURL)))
        let webView = session.makeWebView()
        webView.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = webView.frame
        window.addSubview(webView)
        window.isHidden = false
        defer { window.isHidden = true }
        let driver = PageDriver(session: session)
        let clock = ContinuousClock()
        let start = clock.now

        func ref(_ label: String, in state: String) throws -> Int {
            let line = try #require(state.split(separator: "\n").first { $0.contains(label) && $0.hasPrefix("[") })
            let match = try #require(line.firstMatch(of: /^\[(\d+)\]/))
            return try #require(Int(match.output.1))
        }

        var mark = clock.now
        let before = session.navigationsStarted
        webView.load(URLRequest(url: checkoutURL))
        try await settle { session.navigationsStarted > before }
        try #require(await driver.settle(since: before, expectNavigation: true))
        _ = try await webView.evaluateJavaScript("window.scrollTo(0, document.body.scrollHeight); 1")
        var state = try await driver.snapshot()
        Self.report("checkout.open", clock.now - mark)
        #expect(state.contains("Still needed"))
        #expect(state.contains("Steps: Cart ✓ › Shipping (current) › Payment"))

        mark = clock.now
        let email = try #require(state.split(separator: "\n").first { $0.contains("\"Email *\"") && $0.contains("input:email") }?.firstMatch(of: /\[(\d+)\]/)).output.1
        try await driver.act("type", ["ref": Int(email)!, "text": "taylor@example.com"])
        try await driver.act("type", ["ref": try ref("\"ZIP\"", in: state), "text": "35203"])
        state = try await driver.snapshot()
        Self.report("checkout.fill", clock.now - mark)
        #expect(!state.contains("Still needed"))

        mark = clock.now
        let result = try await driver.act("click", ["ref": try ref("\"Continue to payment\"", in: state)])
        state = try await driver.snapshot()
        Self.report("checkout.continue", clock.now - mark)
        #expect(result["navigated"]?.bool == true)
        #expect(state.contains("# Payment"))

        Self.report("checkout.total", clock.now - start)
    }
}
