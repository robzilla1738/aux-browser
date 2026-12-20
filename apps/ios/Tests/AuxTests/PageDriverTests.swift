import AuxAI
import Foundation
import Synchronization
import Testing
import WebKit
@testable import Aux

/// Drives a small shop page the way the agent does: read it, choose, tap, type.
@MainActor
@Suite(.serialized)
struct PageDriverTests {
    static let shop = """
    <html><head><title>Shop</title><meta name="viewport" content="width=device-width"></head><body>
    <header>
      <input type="search" id="q" aria-label="Search the shop"><button id="go">Go</button>
      <a href="/cart" id="cart">Cart (<span id="count">0</span>)</a>
    </header>
    <h1>Results</h1>
    <div class="item">
      <h2><a href="#p1">AirPods Pro (2nd generation)</a></h2>
      <span>$249.00</span>
      <select id="qty" aria-label="Quantity"><option>1</option><option>2</option><option>3</option></select>
      <button id="add" onclick="var c=document.getElementById('count'); c.textContent = (+c.textContent) + (+document.getElementById('qty').value)">Add to Cart</button>
    </div>
    <div style="display:none"><button>Hidden thing</button></div>
    <form id="login" onsubmit="event.preventDefault(); document.title = 'submitted:' + document.getElementById('email').value">
      <input id="email" type="email" autocomplete="username" placeholder="Email">
      <input type="password" id="pw" placeholder="Password">
      <button type="submit">Place your order</button>
    </form>
    <p id="echo"></p>
    <script>
      document.getElementById('q').addEventListener('input', e => { document.getElementById('echo').textContent = 'typed:' + e.target.value; });
    </script>
    </body></html>
    """

    private func loadedDriver(window: UIWindow? = nil) async throws -> PageDriver {
        try await driver(html: Self.shop, readyWhen: "add", window: window)
    }

    private func ref(_ label: String, in state: String) throws -> Int {
        let line = try #require(state.split(separator: "\n").first { $0.hasPrefix("[") && $0.contains("\"\(label)\"") })
        let match = try #require(line.firstMatch(of: /^\[(\d+)\]/))
        return try #require(Int(match.output.1))
    }

    @Test func readsPageAsTextAndNumberedControls() async throws {
        let driver = try await loadedDriver()
        let state = try await driver.snapshot()
        #expect(state.contains("Title: Shop"))
        #expect(state.contains("# Results"))
        #expect(state.contains("link \"AirPods Pro (2nd generation)\""))
        #expect(state.contains("$249.00"))
        #expect(state.contains("button \"Add to Cart\""))
        #expect(state.contains("select \"Quantity\" = \"1\""))
        #expect(state.contains("input:search \"Search the shop\" (empty)"))
        #expect(state.contains("(private, empty)"))
        #expect(state.contains("asks for a password"))
        #expect(!state.contains("Hidden thing"))
    }

    @Test func aClickWaitsForTheDestinationAndReadsItInsteadOfTheOldPage() async throws {
        let server = try FixtureServer { path, _ in
            switch path {
            case "/from": .html(#"<a href="/slow">Open destination</a>"#)
            case "/slow": .html("<h1>On the destination</h1>", delay: .milliseconds(600))
            default: nil
            }
        }
        try await server.start()
        defer { server.stop() }
        let window = try window()
        defer { window.isHidden = true }
        let driver = try await served(server.base.appending(path: "from"), window: window)
        let state = try await driver.snapshot()
        let result = try await driver.act("click", ["ref": try ref("Open destination", in: state)])
        #expect(result["navigates"]?.bool == true)
        #expect(result["navigated"]?.bool == true)
        #expect(try await driver.snapshot().contains("# On the destination"))
    }

    @Test func stoppingBeforeNavigationStartsEndsTheWaitWithoutOpeningAWebView() async {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        let driver = PageDriver(session: session)
        let began = AsyncStream<Void>.makeStream()
        let action = Task {
            began.continuation.yield(())
            began.continuation.finish()
            return await driver.settle(since: session.navigationsStarted, expectNavigation: true)
        }
        for await _ in began.stream { break }
        let stopped = ContinuousClock.now
        action.cancel()
        #expect(await action.value == false)
        #expect(stopped.duration(to: .now) < .seconds(1))
        #expect(session.webView == nil)
    }

    @Test func aJavaScriptEvaluationCanTimeOutOrBeCanceledWithoutWaitingForWebKit() async throws {
        let driver = try await loadedDriver()
        let webView = try #require(driver.session.webView)
        let script = "window.pending = new Promise(() => {}); return await window.pending;"
        await #expect(throws: PageDriver.Failure.self) {
            try await webView.evaluate(script, contentWorld: .page, timeout: .milliseconds(50)) { $0 as? String }
        }
        let evaluation = Task {
            try await webView.evaluate(script, contentWorld: .page, timeout: .seconds(1)) { $0 as? String }
        }
        try await Task.sleep(for: .milliseconds(50))
        evaluation.cancel()
        await #expect(throws: CancellationError.self) {
            try await evaluation.value
        }
    }

    @Test func choosesTapsAndTypes() async throws {
        let window = try window()
        defer { window.isHidden = true }
        let driver = try await loadedDriver(window: window)
        var state = try await driver.snapshot()
        try await driver.act("choose", ["ref": try ref("Quantity", in: state), "option": "2"])
        try await driver.act("click", ["ref": try ref("Add to Cart", in: state)])
        try await driver.act("type", ["ref": try ref("Search the shop", in: state), "text": "airpods"])
        state = try await driver.snapshot()
        #expect(state.contains("select \"Quantity\" = \"2\""))
        #expect(state.contains("Cart (2)"))
        #expect(state.contains("typed:airpods"))
        #expect(state.contains("value=\"airpods\""))

        try await driver.act("type", ["ref": try ref("Email", in: state), "text": "a@b.co", "submit": true])
        try await Task.sleep(for: .milliseconds(200))
        #expect(driver.session.webView?.title == "submitted:a@b.co")
    }

    @Test func privateFieldsTakeAYesAndStaleNumbersFail() async throws {
        let driver = try await loadedDriver()
        let state = try await driver.snapshot()
        let passwordText = try #require(state.split(separator: "\n").first { $0.contains("private") }?.firstMatch(of: /^\[(\d+)\]/)?.output.1)
        let password = try #require(Int(passwordText))
        await #expect(throws: PageDriver.Failure.self) {
            try await driver.act("type", ["ref": password, "text": "hunter2"])
        }
        // With the person's yes (or their "never ask" setting) the value goes in, and the page's state never shows it.
        try await driver.act("type", ["ref": password, "text": "hunter2", "allowSecret": true])
        #expect(try await driver.snapshot().contains("hunter2") == false)
        await #expect(throws: PageDriver.Failure.self) {
            try await driver.act("click", ["ref": 999])
        }
        let info = try await driver.run("inspect", ["ref": try ref("Place your order", in: state)])
        #expect(info["label"]?.string == "Place your order")
    }

    @Test func keepsNumbersAcrossSnapshotsAndHidesItsOverlay() async throws {
        let driver = try await loadedDriver()
        let first = try await driver.snapshot()
        let add = try ref("Add to Cart", in: first)
        let webView = try #require(driver.session.webView)
        _ = try await webView.evaluateJavaScript("""
            const b = document.createElement('button'); b.textContent = 'New deal';
            document.querySelector('h1').after(b); 1
            """)
        try await driver.act("click", ["ref": add])
        let second = try await driver.snapshot()
        #expect(try ref("Add to Cart", in: second) == add)
        #expect(second.contains("button \"New deal\""))
        #expect(second.contains("Cart (1)"))
        let overlay = try await webView.evaluateJavaScript("document.querySelectorAll('aux-agent-overlay').length") as? Int
        #expect(overlay == 1)
        #expect(!second.contains("Tap ·"))
    }

    @Test func documentRefsNeverSpillIntoAnotherFrameOrTab() async throws {
        let first = try await loadedDriver()
        let second = try await loadedDriver()
        let source = try await first.snapshot()
        _ = try await second.snapshot()
        let original = try ref("Add to Cart", in: source)
        await #expect(throws: PageDriver.Failure.self) { try await second.run("inspect", ["ref": original]) }
        let view = try #require(first.session.webView)
        let owner = AgentFrames.shared.main(in: view)
        for index in [9_999, 10_000, 10_001, 99_999] {
            let diagonal = owner + index
            #expect(PageDriver.document(for: diagonal * (diagonal + 1) / 2 + owner) == owner)
        }
        _ = try await view.evaluateJavaScript("window.presses=0;document.addEventListener('keydown',()=>window.presses++);1")
        await #expect(throws: PageDriver.Failure.self) { try await first.act("press", ["key": "Enter"], frameIndex: owner + 99_999) }
        #expect(try await view.evaluateJavaScript("window.presses") as? Int == 0)
    }

    @Test func orderedEditsRebuildEveryVisibleLine() {
        let old = "Step 1\nNext\nNext\nBack\nStill needed: email"
        for new in ["Step 2\nNext\nNext\nBack\nStill needed: email", "Step 1\nBack\nNext\nNext\nStill needed: email",
                    "Step 1\nNext\nBack\nStill needed: email", old + "\nNo visible change since the last state.", old + "\n\n", ""] {
            let edit = PageDriver.LineEdit(from: old, to: new)
            var lines = old.components(separatedBy: "\n")
            lines.replaceSubrange(edit.start..<(edit.start + edit.removed), with: edit.inserted)
            #expect(lines.joined(separator: "\n") == new)
        }
    }

    @Test func deltaStatesShowOnlyWhatChanged() async throws {
        let driver = try await loadedDriver()
        let first = try await driver.state(delta: true)
        #expect(!first.isDelta)
        try await driver.act("click", ["ref": try ref("Add to Cart", in: first.text)])
        let second = try await driver.state(delta: true)
        #expect(second.isDelta)
        #expect(second.text.contains("Cart (1)"))
        #expect(!second.text.contains("# Results"))
        let third = try await driver.state(delta: true)
        #expect(third.text.contains("No visible change"))
        #expect(try await driver.snapshot().contains("# Results"))
    }

    @Test func numbersSeeThroughNativeButtonsOverStyledLabels() async throws {
        let driver = try await loadedDriver()
        let webView = try #require(driver.session.webView)
        _ = try await webView.evaluateJavaScript("""
            document.body.insertAdjacentHTML('beforeend', `
              <span class="a-button" style="position:relative;display:inline-block;padding:8px 16px;cursor:pointer" onclick="">
                <input id="atc" type="submit" aria-labelledby="atc-label" style="position:absolute;inset:0;opacity:0;width:100%;height:100%"
                  onclick="document.title='added'; return false">
                <span id="atc-label">Add to Cart, Amazon</span>
              </span>`); 1
            """)
        let state = try await driver.snapshot()
        let line = try #require(state.split(separator: "\n").first { $0.contains("Add to Cart, Amazon") })
        #expect(line.contains("button"))
        try await driver.act("click", ["ref": try ref("Add to Cart, Amazon", in: state)])
        #expect(webView.title == "added")
    }

    /// A driver on `html`, loaded in place like the shop page.
    private func driver(html: String, readyWhen id: String, window: UIWindow? = nil) async throws -> PageDriver {
        try await driver(html: html, readyWhen: "document.getElementById('\(id)')", named: id, window: window)
    }

    /// A driver once the page's `condition` holds, as a script expression.
    private func driver(html: String, readyWhen condition: String, named name: String, window: UIWindow? = nil) async throws -> PageDriver {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        let webView = session.makeWebView()
        webView.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window?.addSubview(webView)
        webView.loadHTMLString(html, baseURL: URL(string: "https://shop.example/"))
        let deadline = Date.now.addingTimeInterval(10)
        while Date.now < deadline {
            try await Task.sleep(for: .milliseconds(100))
            if let ready = try? await webView.evaluateJavaScript("(\(condition)) ? 'yes' : 'no'") as? String, ready == "yes" {
                return PageDriver(session: session)
            }
        }
        throw PageDriver.Failure(message: "The fixture did not load \(name).")
    }

    /// A driver on a page from the fixture server, in a window so WebKit doesn't throttle it.
    private func served(_ url: URL, window: UIWindow) async throws -> PageDriver {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(url)))
        var finished = false
        session.callbacks.didVisit = { visited, _ in finished = visited == url }
        let webView = session.makeWebView()
        webView.frame = window.bounds
        window.addSubview(webView)
        let deadline = ContinuousClock.now + .seconds(15)
        while !finished, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        try #require(finished, "The fixture did not finish loading \(url).")
        return PageDriver(session: session)
    }

    private func window() throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.isHidden = false
        return window
    }

    @Test func showsWhatACheckoutStillNeedsAndRefusesDisabledButtons() async throws {
        let driver = try await driver(html: Fixtures.checkout(), readyWhen: "next")
        let webView = try #require(driver.session.webView)
        _ = try await webView.evaluateJavaScript("window.scrollTo(0, document.body.scrollHeight); 1")
        var state = try await driver.snapshot()
        #expect(state.contains("Steps: Cart ✓ › Shipping (current) › Payment"))
        #expect(state.contains("Page messages:"))
        #expect(state.contains("Enter a 5-digit ZIP code"))
        #expect(state.contains("Still needed"))
        #expect(state.contains("\"Email *\" empty"))
        #expect(state.contains("## Contact"))
        #expect(state.contains("Form fields off screen:"))
        #expect(state.contains("button \"Continue to payment\" disabled"))

        do {
            try await driver.act("click", ["ref": try ref("Continue to payment", in: state)])
            Issue.record("Tapping a disabled button should fail.")
        } catch let failure as PageDriver.Failure {
            #expect(failure.message.contains("disabled"))
            #expect(failure.message.contains("Email *"))
        }

        let email = try #require(state.split(separator: "\n").first { $0.contains("\"Email *\"") && $0.contains("input:email") }?.firstMatch(of: /\[(\d+)\]/)).output.1
        try await driver.act("type", ["ref": Int(email)!, "text": "taylor@example.com"])
        try await driver.act("type", ["ref": try ref("ZIP", in: state), "text": "35203"])
        state = try await driver.snapshot()
        #expect(!state.contains("Still needed"))
        #expect(!state.contains("Enter a 5-digit ZIP code"))
        try await driver.act("click", ["ref": try ref("Continue to payment", in: state)])
        #expect(webView.title == "payment")
    }

    @Test func onlyDialogsReallyShowingHideThePage() async throws {
        let driver = try await loadedDriver()
        let webView = try #require(driver.session.webView)
        _ = try await webView.evaluateJavaScript("""
            document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-label="Menu" style="position:fixed;left:-400px;top:0;width:300px;height:600px"><a href="#">Menu link</a></div>'); 1
            """)
        var state = try await driver.snapshot()
        #expect(state.contains("# Results"))
        #expect(!state.contains("A dialog is open"))

        _ = try await webView.evaluateJavaScript("""
            document.body.insertAdjacentHTML('beforeend', '<div role="dialog" aria-modal="true" aria-label="Join our list" style="position:fixed;inset:40px;background:#fff;z-index:10"><p>Get 10% off</p><button aria-label="Close">×</button></div>'); 1
            """)
        state = try await driver.snapshot()
        #expect(state.contains("A dialog is open (\"Join our list\")"))
        #expect(state.contains("To close it: ["))
        #expect(state.contains("Get 10% off"))
        #expect(!state.contains("# Results"))
    }

    @Test func checksThatTypingStuck() async throws {
        let driver = try await loadedDriver()
        let webView = try #require(driver.session.webView)
        _ = try await webView.evaluateJavaScript("""
            document.body.insertAdjacentHTML('afterbegin', '<input id="keyed" aria-label="Keyed"><input id="phone" aria-label="Phone"><input id="nope" aria-label="Nope">');
            const k = document.getElementById('keyed'); let v = '';
            k.addEventListener('keydown', e => { if (e.key.length === 1) v += e.key; });
            k.addEventListener('input', () => { k.value = v; });
            const p = document.getElementById('phone');
            p.addEventListener('input', () => { const d = p.value.replace(/\\D/g, '').slice(0, 10); p.value = d.length > 6 ? '(' + d.slice(0, 3) + ') ' + d.slice(3, 6) + '-' + d.slice(6) : d; });
            const n = document.getElementById('nope');
            n.addEventListener('input', () => { n.value = ''; });
            1
            """)
        let state = try await driver.snapshot()
        var result = try await driver.act("type", ["ref": try ref("Keyed", in: state), "text": "hello"])
        #expect(result["shows"]?.string == nil)
        #expect(try await webView.evaluateJavaScript("document.getElementById('keyed').value") as? String == "hello")
        result = try await driver.act("type", ["ref": try ref("Phone", in: state), "text": "2055551234"])
        #expect(result["shows"]?.string == nil)
        #expect(try await webView.evaluateJavaScript("document.getElementById('phone').value") as? String == "(205) 555-1234")
        result = try await driver.act("type", ["ref": try ref("Nope", in: state), "text": "abc"])
        #expect(result["shows"]?.string == "")
    }

    @Test func readsAndTapsInsideCrossOriginFrames() async throws {
        let server = try await AgentBenchTests.server()
        defer { server.stop() }
        let window = try window()
        defer { window.isHidden = true }
        var components = URLComponents(url: server.base.appending(path: "framed"), resolvingAgainstBaseURL: false)!
        components.queryItems = [URLQueryItem(name: "frame", value: "http://localhost:\(server.port)/frame")]
        let driver = try await served(components.url!, window: window)
        let webView = try #require(driver.session.webView)
        let deadline = Date.now.addingTimeInterval(10)
        while AgentFrames.shared.frames(in: webView).isEmpty, Date.now < deadline {
            try await Task.sleep(for: .milliseconds(100))
        }
        let state = try await driver.snapshot()
        #expect(state.contains("Inside the embedded frame from localhost"))
        let save = try ref("Save card", in: state)
        #expect(driver.frameHost(forRef: save) == "localhost")
        try await driver.act("click", ["ref": save])
        let tapped = Date.now.addingTimeInterval(3)
        while webView.title != "frame:saved", Date.now < tapped { try await Task.sleep(for: .milliseconds(50)) }
        #expect(webView.title == "frame:saved")
    }

    @Test func shortCrossOriginStatusChangesSurviveReordering() async throws {
        let children = try FixtureServer { path, _ in
            switch path {
            case "/status": .html("""
                <body><p>Pending</p><script>
                onmessage = e => { document.querySelector("p").textContent = e.data; parent.postMessage("updated", "*") }
                </script></body>
                """)
            case "/next": .html("<p>Next step</p>")
            default: nil
            }
        }
        try await children.start()
        defer { children.stop() }
        let server = try FixtureServer { _, _ in
            .html("""
                <iframe id="status" src="http://localhost:\(children.port)/status"></iframe>
                <iframe id="next" src="http://127.0.0.1:\(children.port)/next"></iframe>
                <script>onmessage = e => document.title = e.data</script>
                """)
        }
        try await server.start()
        defer { server.stop() }
        let window = try window()
        defer { window.isHidden = true }
        let driver = try await served(server.base.appending(path: "root"), window: window)
        let webView = try #require(driver.session.webView)
        let deadline = Date.now.addingTimeInterval(10)
        while AgentFrames.shared.frames(in: webView).count < 2, Date.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
        }
        let initial = try await driver.state(delta: false)
        #expect(initial.text.components(separatedBy: "Pending").last?.contains("Next step") == true)
        #expect(initial.text.contains("Pending"))
        _ = try await webView.evaluateJavaScript("document.querySelector('#status').contentWindow.postMessage('Confirmed', '*')")
        while webView.title != "updated", Date.now < deadline { try await Task.sleep(for: .milliseconds(50)) }
        let changed = try await driver.state(delta: true)
        #expect(!changed.unchanged && changed.text.contains("Confirmed"))
        #expect(try await driver.state(delta: true).unchanged)
        _ = try await webView.evaluateJavaScript("document.body.prepend(document.querySelector('#next'))")
        var reordered = try await driver.state(delta: true)
        while !reordered.text.contains("Next step"), Date.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
            reordered = try await driver.state(delta: false)
        }
        #expect(reordered.text.contains("Next step"))
        let final = try await driver.state(delta: false)
        #expect(final.text.components(separatedBy: "Next step").last?.contains("Confirmed") == true)
        #expect(try await driver.state(delta: true).unchanged)
    }

    @Test func drivesPagesWithStrictContentSecurity() async throws {
        let server = try await AgentBenchTests.server()
        defer { server.stop() }
        let window = try window()
        defer { window.isHidden = true }
        let driver = try await served(server.base.appending(path: "strict"), window: window)
        let webView = try #require(driver.session.webView)
        let state = try await driver.snapshot()
        #expect(state.contains("# Strict page"))
        try await driver.act("click", ["ref": try ref("Tap me", in: state)])
        #expect(webView.title == "tapped")
        let overlay = try await webView.evaluateJavaScript("document.querySelectorAll('aux-agent-overlay').length") as? Int
        #expect(overlay == 1)
    }

    @Test func givesUpOnAPageThatNeverAnswers() async throws {
        let driver = try await loadedDriver()
        let webView = try #require(driver.session.webView)
        let clock = ContinuousClock()
        let start = clock.now
        await #expect(throws: PageDriver.Failure.self) {
            // Holding the resolver keeps the promise reachable, so WebKit can't give up on it first.
            _ = try await webView.evaluate("return await new Promise(r => { window.__hold = r; })", contentWorld: .page, timeout: .milliseconds(300)) { $0 as? String }
        }
        #expect(clock.now - start < .seconds(2))
    }

    /// Enter in a form presses its submit button, so the button's words are what the agent has to ask about.
    @Test func enterNamesTheButtonItWouldPress() async throws {
        let driver = try await loadedDriver()
        let state = try await driver.snapshot()
        let form = try await driver.run("submitting", ["ref": try ref("Email", in: state)])
        #expect(form["form"]?.bool == true)
        #expect(form["label"]?.string == "Place your order")
        #expect(form["pays"]?.bool == false)
        let search = try await driver.run("submitting", ["ref": try ref("Search the shop", in: state)])
        #expect(search["form"]?.bool == false)
    }

    /// A form that takes a card pays when it's submitted, whatever its button says.
    @Test func aFormWithACardFieldPaysInAnyLanguage() async throws {
        let driver = try await loadedDriver()
        let webView = try #require(driver.session.webView)
        _ = try await webView.evaluateJavaScript("""
        document.body.insertAdjacentHTML('beforeend', '<form id="pay"><input id="card" autocomplete="cc-number" placeholder="Kartennummer"><button type="submit">Jetzt kaufen</button></form>'); 1
        """)
        let state = try await driver.snapshot()
        let button = try await driver.run("inspect", ["ref": try ref("Jetzt kaufen", in: state)])
        #expect(button["pays"]?.bool == true)
        let enter = try await driver.run("submitting", ["ref": try ref("Kartennummer", in: state)])
        #expect(enter["pays"]?.bool == true)
        #expect(!PhoneAgentTools.isFinalStep("Jetzt kaufen"))
    }

    @Test func adFramesAreKnownAdDomainsOnly() {
        #expect(AgentFrames.isAd("securepubads.g.doubleclick.net"))
        #expect(AgentFrames.isAd("cdn.taboola.com"))
        #expect(!AgentFrames.isAd("www.youtube.com"))
        #expect(!AgentFrames.isAd("adservice-reviews.com"))
        #expect(!AgentFrames.isAd("criteo-careers.example"))
    }

    @Test func spotsFinalSteps() {
        for label in ["Place your order", "Buy Now", "Pay $24.99", "Delete account", "Confirm and pay", "Start free trial", "Purchase", "Transfer"] {
            #expect(PhoneAgentTools.isFinalStep(label), "\(label)")
        }
        // Sending labels are final on any control that acts, unless it opens a menu or composer; a link isn't one.
        for label in ["Send", "Post", "Tweet", "Publish", "Reply", "Send now", "Post comment"] {
            #expect(PhoneAgentTools.isFinalStep(label), "\(label)")
            #expect(!PhoneAgentTools.isFinalStep(label, control: .init(opens: true)), "\(label)")
            #expect(!PhoneAgentTools.isFinalStep(label, control: .init(actionable: false)), "\(label)")
        }
        // Submit sends beside a message field, not on a search form.
        #expect(PhoneAgentTools.isFinalStep("Submit", control: .init(inComposer: true)))
        #expect(!PhoneAgentTools.isFinalStep("Submit"))
        // Nothing asks where release 709 didn't, decorated labels included, as 709 read them.
        for label in ["Comment", "Repost", "Share", "Send invite", "Empty trash", "Send ➤", "Reply (2)"] {
            #expect(!PhoneAgentTools.asked709(label) && !PhoneAgentTools.isFinalStep(label), "\(label)")
        }
        for label in ["Purchase history", "Free trial details", "Transfer guide", "Reply to all comments", "Published articles"] {
            #expect(!PhoneAgentTools.isFinalStep(label, control: .init(submits: true)), "\(label)")
        }
        for label in ["Add to Cart", "Proceed to checkout", "Search", "Next", "See all buying options", "Sort by: Featured",
                      "Submit", "Confirm", "Delete filter", "Sign up", "Subscribe", "Unsubscribe", "Create account"] {
            #expect(!PhoneAgentTools.isFinalStep(label), "\(label)")
        }
    }

    @Test func snapshotWidthScalesWithViewportUpTo1024() {
        #expect(PageDriver.snapshotWidth(for: 0) == 390)
        #expect(PageDriver.snapshotWidth(for: 375) == 390)
        #expect(PageDriver.snapshotWidth(for: 820) == 820)
        #expect(PageDriver.snapshotWidth(for: 1366) == 1024)
    }

    @Test func contentEditableTypingAppendsAtEndAndVerifies() async throws {
        let html = """
        <html><body>
        <div id="composer" contenteditable="true" role="textbox" aria-label="Message">Hello</div>
        </body></html>
        """
        let driver = try await driver(html: html, readyWhen: "composer")
        let webView = try #require(driver.session.webView)
        let state = try await driver.snapshot()
        let composer = try ref("Message", in: state)
        _ = try await driver.act("type", ["ref": composer, "text": " world", "clear": false])
        let text = try await webView.evaluateJavaScript("document.getElementById('composer').innerText.trim()") as? String
        #expect(text == "Hello world")
        _ = try await driver.act("type", ["ref": composer, "text": "!", "append": true])
        let appended = try await webView.evaluateJavaScript("document.getElementById('composer').innerText.trim()") as? String
        #expect(appended == "Hello world!")
    }

    @Test func fractionalScrollUpHorizontalScrollAndShadowDomWork() async throws {
        let html = """
        <html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
        body { margin: 0; height: 2400px; width: 2400px; }
        </style></head><body>
        <div id="host"></div>
        <script>
        const root = document.getElementById('host').attachShadow({mode: 'open'});
        root.innerHTML = '<span id="lbl">Shadow Email</span><input id="email" type="email" autocomplete="username" aria-labelledby="lbl"><p>Hidden Shadow Needle</p>';
        </script>
        </body></html>
        """
        let window = try window()
        defer { window.isHidden = true }
        let driver = try await driver(html: html, readyWhen: "host", window: window)
        let webView = try #require(driver.session.webView)

        // Small/fractional scrollY (> 0) must still scroll cleanly back to 0 (never gated by scrollY >= 1).
        #expect(PageDriverScript.source.contains("window.scrollY > 0"))
        webView.scrollView.setContentOffset(CGPoint(x: 0, y: 0.5), animated: false)
        try await Task.sleep(for: .milliseconds(50))
        let beforeY = (try await webView.evaluateJavaScript("window.scrollY") as? Double) ?? 0
        #expect(beforeY > 0)
        let up = try await driver.run("scroll", ["direction": "up"])
        #expect(up["scrolled"]?.bool == true)
        let afterY = (try await webView.evaluateJavaScript("window.scrollY") as? Double) ?? -1
        #expect(afterY == 0)

        // Horizontal scroll waits for smooth scroll to settle.
        let right = try await driver.run("scroll", ["direction": "right"])
        #expect(right["scrolled"]?.bool == true)

        // Shadow DOM aria-labelledby, find_text, and signInField all pierce open shadow roots.
        let state = try await driver.snapshot()
        #expect(state.contains("Shadow Email"))
        let found = try await driver.findText("Hidden Shadow Needle")
        #expect(found.result["found"]?.bool == true)
        #expect(found.result["context"]?.string?.contains("Hidden Shadow Needle") == true)
        let signIn = await driver.highlightSignInField()
        #expect(signIn == true)
    }

    @Test func sameOriginIframeChangesAreNotReportedAsUnchanged() async throws {
        let html = """
        <html><body>
        <h1 id="top">Parent</h1>
        <iframe id="child" srcdoc="<p id='msg'>Initial</p><button id='btn' onclick=&quot;document.getElementById('msg').textContent='Updated'&quot;>Bump</button>"></iframe>
        </body></html>
        """
        let window = try window()
        defer { window.isHidden = true }
        // The frame loads its own document after the parent's, so wait for the frame's text.
        let driver = try await driver(html: html, readyWhen: "document.getElementById('child')?.contentDocument?.getElementById('msg')", named: "the frame", window: window)
        let webView = try #require(driver.session.webView)
        let first = try await driver.state(delta: true)
        #expect(first.text.contains("Initial"))
        _ = try await webView.evaluateJavaScript("document.getElementById('child').contentDocument.getElementById('btn').click(); 1")
        let second = try await driver.state(delta: true)
        #expect(!second.unchanged)
        #expect(second.text.contains("Updated"))
    }

    @Test func inspectedEnterAllowsEnablementButDetectsReplacedButtonsAndChangedEndpoints() async throws {
        let html = """
        <form id="order" onsubmit="event.preventDefault(); window.count++">
          <input aria-label="Reference" id="entry">
          <button id="save" disabled name="action" value="save" formaction="https://example.test/save">Save</button>
        </form>
        <script>
          window.count = 0;
          document.getElementById('entry').oninput = () => { document.getElementById('save').disabled = false; };
        </script>
        """
        let driver = try await driver(html: html, readyWhen: "entry")
        let web = try #require(driver.session.webView)
        let state = try await driver.snapshot()
        let field = try ref("Reference", in: state)
        func arguments() async throws -> [String: Any] {
            let info = try await driver.run("submitting", ["ref": field])
            var args: [String: Any] = ["ref": field, "submit": true, "text": "new"]
            for key in ["formRef", "submitterRef", "inspection"] { args[key] = try #require(info[key]?.int) }
            return args
        }

        _ = try await driver.act("type", arguments())
        let accepted = try await web.evaluateJavaScript("window.count") as? Int
        #expect(accepted == 1)
        for change in [
            "entry.oninput = () => { save.formAction = 'https://example.test/other'; }",
            "entry.oninput = null; entry.onkeydown = () => { save.formMethod = 'post'; }",
            "entry.onkeydown = null; save.disabled = true; entry.oninput = () => { save.outerHTML = '<button id=save>Other</button>'; }",
        ] {
            _ = try await web.evaluateJavaScript(change + "; 1")
            do {
                _ = try await driver.act("type", arguments())
                Issue.record("A different action was activated")
            } catch {
                #expect(error.localizedDescription.contains("form action changed"))
            }
        }
        let final = try await web.evaluateJavaScript("window.count") as? Int
        #expect(final == 1)
    }

    @Test func privateMismatchHidesTheSiteValueAndEnterKeepsTheInspectedForm() async throws {
        let html = """
        <form id="keyboard" onsubmit="event.preventDefault(); window.result = event.submitter?.id || 'implicit'">
          <input aria-label="Keyboard" id="entry">
        </form>
        <input id="otp" autocomplete="section-signin one-time-code" aria-label="Code">
        <input id="ordinary" autocomplete="not-one-time-code" aria-label="Ordinary">
        <script>
          document.getElementById('entry').oninput = () => {
            if (!document.getElementById('late')) {
              document.getElementById('keyboard').insertAdjacentHTML('beforeend', '<button id="late" formaction="/other">Other</button>');
            }
          };
          document.getElementById('otp').oninput = e => { e.target.value = 'private-replacement'; };
        </script>
        """
        let driver = try await driver(html: html, readyWhen: "entry")
        let webView = try #require(driver.session.webView)
        let state = try await driver.snapshot()
        let field = try ref("Keyboard", in: state)
        let inspected = try await driver.run("submitting", ["ref": field])
        let form = try #require(inspected["formRef"]?.int)
        #expect(inspected["submitterRef"]?.int == nil)
        _ = try await driver.act("type", ["ref": field, "text": "test", "submit": true, "formRef": form])
        let result = try await webView.evaluateJavaScript("window.result") as? String
        #expect(result == "implicit")

        let code = try ref("Code", in: state)
        let mismatch = try await driver.act("type", ["ref": code, "text": "123456", "allowSecret": true])
        #expect(mismatch["privateMismatch"]?.bool == true)
        #expect(mismatch["shows"]?.string == nil)
        #expect(try await driver.snapshot().contains("private-replacement") == false)
        let ordinary = try await driver.run("inspect", ["ref": try ref("Ordinary", in: state)])
        #expect(ordinary["secret"]?.bool == false)
    }

    @Test func enterSubmissionMatchesInspectedSubmitterAndAvoidsDoubleSubmit() async throws {
        let html = """
        <html><body>
        <form id="ext" onsubmit="event.preventDefault(); window.__submits = (window.__submits || []); window.__submits.push(event.submitter ? event.submitter.id : 'none');">
          <input id="note" aria-label="Note">
          <button id="cancel" type="button">Cancel</button>
        </form>
        <button id="send-ext" type="submit" form="ext" formaction="https://example.test/send" formmethod="post" name="action" value="send">Send now</button>
        <button id="other-ext" type="submit" form="ext" formaction="https://example.test/other">Other</button>

        <form id="guarded" onsubmit="event.preventDefault(); window.__guarded = (window.__guarded || 0) + 1;">
          <input id="g-in" aria-label="Guarded">
          <button id="g-btn" type="submit">Save</button>
        </form>
        <script>
          document.getElementById('ext').addEventListener('submit', e => {
            window.__action = [e.submitter.formAction, e.submitter.formMethod, new FormData(e.target, e.submitter).get('action')];
          });
          document.getElementById('g-in').addEventListener('keydown', e => {
            if (e.key === 'Enter') document.getElementById('guarded').requestSubmit(document.getElementById('g-btn'));
          });
        </script>
        </body></html>
        """
        let driver = try await driver(html: html, readyWhen: "send-ext")
        let webView = try #require(driver.session.webView)
        let state = try await driver.snapshot()

        // External button[form=ext] is resolved as the form's default submitter and used by Enter.
        let noteRef = try ref("Note", in: state)
        let sub = try await driver.run("submitting", ["ref": noteRef])
        #expect(sub["form"]?.bool == true)
        #expect(sub["label"]?.string == "Send now")
        let submitterRef = try #require(sub["submitterRef"]?.int)
        _ = try await driver.act("type", ["ref": noteRef, "text": "hi", "submit": true, "submitterRef": submitterRef])
        let submits = try await webView.evaluateJavaScript("window.__submits") as? [String]
        #expect(submits == ["send-ext"])
        let action = try await webView.evaluateJavaScript("window.__action") as? [String]
        #expect(action == ["https://example.test/send", "post", "send"])

        // Cancellation and a removed default must never click the other submitter.
        _ = try await webView.evaluateJavaScript("note.onkeydown = e => e.preventDefault(); 1")
        _ = try await driver.act("type", ["ref": noteRef, "text": "cancel", "submit": true, "submitterRef": submitterRef])
        _ = try await webView.evaluateJavaScript("note.onkeydown = null; document.getElementById('send-ext').remove(); 1")
        _ = try await driver.act("type", ["ref": noteRef, "text": "stale", "submit": true, "submitterRef": submitterRef])
        let after = try await webView.evaluateJavaScript("window.__submits") as? [String]
        #expect(after == ["send-ext"])

        // Non-submit button inside a form reports form: false.
        let cancelRef = try ref("Cancel", in: state)
        let cancelSub = try await driver.run("submitting", ["ref": cancelRef])
        #expect(cancelSub["form"]?.bool == false)

        // When a page keydown handler already submits the form, Enter must not submit a second time.
        let guardedRef = try ref("Guarded", in: state)
        _ = try await driver.act("type", ["ref": guardedRef, "text": "ok", "submit": true])
        let guardedCount = try await webView.evaluateJavaScript("window.__guarded") as? Int
        #expect(guardedCount == 1)
    }

    @Test func renderedHashRoutesKeepTheirOwnTextAndCitationWhileIdenticalReadsCoalesce() async throws {
        let requests = Mutex(0)
        let server = try FixtureServer(route: { path, _ in
            guard path == "/app" else { return nil }
            return .html("""
            <!DOCTYPE html><title>Invoices</title><article id="invoice"></article>
            <script>
            document.getElementById('invoice').innerText = "Invoice number " + location.hash.split('/').pop();
            </script>
            """)
        }, heard: { request in
            if request.path == "/app", request.isFromWebKit { requests.withLock { $0 += 1 } }
        })
        try await server.start()
        defer { server.stop() }
        let one = try #require(URL(string: "\(server.base.absoluteString)/app#/invoice/1"))
        let two = try #require(URL(string: "\(server.base.absoluteString)/app#/invoice/2"))
        let reader = HeadlessReader()
        let first = Task { await reader.extracted(of: one) }
        let again = Task { await reader.extracted(of: one) }
        let second = await reader.extracted(of: two)
        let result = await first.value
        #expect(result?.text.contains("Invoice number 1") == true)
        #expect(result?.url == one.absoluteString)
        #expect(second?.text.contains("Invoice number 2") == true)
        #expect(second?.url == two.absoluteString)
        #expect(await again.value?.url == one.absoluteString)
        #expect(await reader.extracted(of: one)?.url == one.absoluteString)
        #expect(requests.withLock { $0 } == 2)
    }

    @Test func headlessReadCacheSeparatesHashRoutesAndContexts() async {
        let invoice1 = URL(string: "https://app.example/#/invoice/1")!
        let invoice2 = URL(string: "https://app.example/#/invoice/2")!
        #expect(HeadlessReader.isHashRoute(invoice1))
        #expect(HeadlessReader.isHashRoute(URL(string: "https://app.example/#!/settings")!))
        #expect(!HeadlessReader.isHashRoute(URL(string: "https://app.example/doc#heading")!))
        #expect(!HeadlessReader.isHashRoute(URL(string: "https://app.example/doc")!))

        let cache = ReadCache()
        let defaultSettings = SiteSettings()
        let key1 = HeadlessReader.cacheKey(for: invoice1, background: false, settings: defaultSettings)
        let key2 = HeadlessReader.cacheKey(for: invoice2, background: false, settings: defaultSettings)
        let key1Bg = HeadlessReader.cacheKey(for: invoice1, background: true, settings: defaultSettings)
        var relaxed = SiteSettings()
        relaxed.blockAds = !defaultSettings.blockAds
        let key1Relaxed = HeadlessReader.cacheKey(for: invoice1, background: false, settings: relaxed)

        #expect(key1 != key2)
        #expect(key1 != key1Bg)
        #expect(key1 != key1Relaxed)

        let p1 = await cache.page(for: key1) { ExtractedPage(title: "Invoice 1", url: invoice1.absoluteString, text: "First invoice") }
        let p2 = await cache.page(for: key2) { ExtractedPage(title: "Invoice 2", url: invoice2.absoluteString, text: "Second invoice") }
        let p1Bg = await cache.page(for: key1Bg) { ExtractedPage(title: "BG", url: invoice1.absoluteString, text: "Background fetch") }
        #expect(p1?.text == "First invoice")
        #expect(p2?.text == "Second invoice")
        #expect(p1Bg?.text == "Background fetch")
    }

    @Test func finishedAgentRunReleasesBrowserOwnershipAndClearsDialogState() {
        let app = AppModel()
        let tabID = app.open(URL(string: "https://example.com")!, present: false)
        let tab = app.tab(tabID)!
        let session = app.session(for: tab)
        session.agentDialogAnswer = AgentDialogAnswer(accept: true, text: "secret")

        app.agent.demoDrive(tabID, mode: "running")
        #expect(app.agent.drivingTabID == tabID)
        #expect(app.agent.isActivelyDriving(tabID))
        #expect(session.callbacks.isAgentDriving())

        // Ending the run keeps the finished banner (`drivingTabID`) but releases active ownership and dialog state.
        app.agent.cancel()
        #expect(!app.agent.isRunning)
        #expect(app.agent.drivingTabID == tabID)
        #expect(!app.agent.isActivelyDriving(tabID))
        #expect(!session.callbacks.isAgentDriving())
        #expect(session.agentDialogAnswer == nil)
        #expect(session.agentDialogs.isEmpty)
        #expect(session.lastAgentDialog == nil)
    }
}
