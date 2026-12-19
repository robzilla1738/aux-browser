import AuxCore
import Foundation
import Testing
import UIKit
import WebKit
@testable import Aux

@MainActor
@Suite(.serialized)
struct NavigationTests {
    // UIKit ignores beginRefreshing when a scroll view is offscreen.
    private func presentPage(_ view: WKWebView) throws -> UIWindow {
        let scene = try #require(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        view.frame = window.bounds
        window.addSubview(view)
        window.isHidden = false
        return window
    }

    @Test func addressBarRespondsToShortReversalsAndIgnoresElasticEdges() {
        var bar = BrowserBarScroll()
        func collapsed(after offset: CGFloat, travel: CGFloat, wasCollapsed: Bool) -> Bool {
            bar.collapsed(after: offset, travel: travel, wasCollapsed: wasCollapsed)
        }
        bar.begin(at: 0)
        #expect(!collapsed(after: -70, travel: 100, wasCollapsed: false))
        #expect(!collapsed(after: 12, travel: 100, wasCollapsed: false))
        #expect(collapsed(after: 18, travel: 100, wasCollapsed: false))
        #expect(collapsed(after: 65, travel: 100, wasCollapsed: true))
        #expect(collapsed(after: 61, travel: 100, wasCollapsed: true))
        #expect(!collapsed(after: 55, travel: 100, wasCollapsed: true))
        bar.begin(at: 78)
        #expect(collapsed(after: 150, travel: 100, wasCollapsed: false))
        #expect(collapsed(after: 100, travel: 100, wasCollapsed: true))
        bar.begin(at: 124)
        #expect(collapsed(after: 125, travel: 100, wasCollapsed: true))
        #expect(!collapsed(after: 90, travel: 100, wasCollapsed: true))
        #expect(!collapsed(after: 0, travel: 100, wasCollapsed: true))
        #expect(!collapsed(after: 45, travel: -30, wasCollapsed: false))
    }

    @Test func pullRefreshTracksThePageUntilFinishOrStop() async throws {
        let server = try FixtureServer { path, _ in
            switch path {
            case "/slow": return .html("", delay: .seconds(2))
            case "/page": return .html("""
                <!doctype html><body><script>
                const visit = Number(sessionStorage.loads || 0) + 1;
                sessionStorage.loads = visit;
                document.title = 'Visit ' + visit;
                if (visit === 2 || visit === 3) {
                    const image = document.createElement('img');
                    image.src = '/slow';
                    document.body.appendChild(image);
                }
                </script></body>
                """)
            default: return nil
            }
        }
        try await server.start()
        defer { server.stop() }
        let url = server.base.appending(path: "page")
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(url), isPrivate: true))
        defer { session.tearDown() }
        let view = session.makeWebView()
        let window = try presentPage(view)
        defer { window.isHidden = true }
        let control = try #require(view.scrollView.refreshControl)
        try await settle { session.title == "Visit 1" && !view.isLoading }
        try #require(session.title == "Visit 1")

        func pull() {
            control.beginRefreshing()
            control.sendActions(for: .valueChanged)
        }
        pull()
        try await settle { session.title == "Visit 2" }
        try #require(view.isLoading)
        #expect(control.isRefreshing)
        #expect(session.isPullRefreshing)
        control.sendActions(for: .valueChanged)
        try await settle { !view.isLoading }
        #expect(!control.isRefreshing)
        #expect(!session.isPullRefreshing)
        #expect(session.title == "Visit 2")

        pull()
        try await settle { session.title == "Visit 3" }
        try #require(control.isRefreshing)
        session.stop()
        #expect(!control.isRefreshing)
        pull()
        try await settle { session.title == "Visit 4" && !view.isLoading }
        #expect(session.title == "Visit 4")
        #expect(!control.isRefreshing)
        #expect(!view.canGoBack)
        #expect(view.url == url)
    }

    @Test func failedRefreshAndTornDownTabReleaseTheirControls() async throws {
        let server = try FixtureServer { _, _ in .html("<title>Online</title>") }
        try await server.start()
        defer { server.stop() }
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(server.base)))
        defer { session.tearDown() }
        let view = session.makeWebView()
        let window = try presentPage(view)
        defer { window.isHidden = true }
        let control = try #require(view.scrollView.refreshControl)
        try await settle { session.title == "Online" && !view.isLoading }
        try #require(session.title == "Online")
        server.stop()
        control.beginRefreshing()
        control.sendActions(for: .valueChanged)
        try #require(control.isRefreshing)
        try await settle { session.loadError != nil }
        #expect(session.loadError != nil)
        #expect(!control.isRefreshing)

        control.beginRefreshing()
        control.sendActions(for: .valueChanged)
        try #require(control.isRefreshing)
        session.tearDown()
        #expect(!control.isRefreshing)
    }

    @Test func systemWebLinksOpenTheirOriginalOrigin() async throws {
        let declaredTypes = try #require(Bundle.main.object(forInfoDictionaryKey: "CFBundleURLTypes") as? [[String: Any]])
        let schemes = declaredTypes.flatMap { $0["CFBundleURLSchemes"] as? [String] ?? [] }
        #expect(Set(schemes).isSuperset(of: ["http", "https", "aux", "auxlink", "auxremote"]))

        let server = try FixtureServer { path, query in
            guard path == "/sign-in", query["next"] == "/account" else { return nil }
            return .html("<title>Sign-in fixture</title>")
        }
        try await server.start()
        defer { server.stop() }
        let url = try #require(URL(string: "\(server.base.absoluteString)/sign-in?next=%2Faccount#passkey"))
        let model = AppModel()
        model.sheet = .settings
        model.beginSearch(text: "Today's weather")
        model.handle(url, from: .outside)
        #expect(model.sheet == nil)
        #expect(model.search == nil)
        let tab = try #require(model.presentedTab)
        defer { model.close(tab.id) }
        #expect(tab.url == url)

        let session = model.session(for: tab)
        let view = session.makeWebView()
        for _ in 0..<100 where session.title != "Sign-in fixture" { try await Task.sleep(for: .milliseconds(50)) }
        let page = try await view.evaluateJavaScript("[location.href, location.origin, document.title]") as? [String]
        #expect(page == [url.absoluteString, server.base.absoluteString, "Sign-in fixture"])
    }

    @Test func historyGetsTheTitleThatArrivesAfterThePageLoads() async throws {
        let server = try FixtureServer { path, _ in path == "/orchard" ? .html("<p>Orchard</p>") : nil }
        try await server.start()
        defer { server.stop() }
        let model = AppModel()
        let url = server.base.appending(path: "orchard")
        let id = model.open(url)
        defer { model.close(id) }
        let tab = try #require(model.tab(id))
        let view = model.session(for: tab).makeWebView()
        for _ in 0..<100 where !model.history.contains(where: { $0.url == url }) {
            try await Task.sleep(for: .milliseconds(50))
        }
        let visit = try #require(model.history.first { $0.url == url })
        #expect(visit.title.isEmpty)
        #expect(visit.displayTitle.hasSuffix("/orchard"))

        _ = try await view.evaluateJavaScript("document.title = 'Orchard visit'")
        for _ in 0..<100 where model.history.first(where: { $0.url == url })?.title != "Orchard visit" {
            try await Task.sleep(for: .milliseconds(50))
        }
        #expect(model.history.first { $0.url == url }?.title == "Orchard visit")
        #expect(model.history.first { $0.url == url }?.visitedAt == visit.visitedAt)
    }

    @Test(arguments: [
        "twitter://timeline",
        "x://home",
        "x-safari-https://x.com/i/flow/login",
        "safari-https://x.com/i/flow/login",
        "intent://x.com/#Intent;scheme=https;end",
        "mailto:test@example.com",
        "tel:5550100",
        "sms:5550100",
    ])
    func blocksAutomaticAppRedirects(address: String) async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let action = NavigationAction(url: try #require(URL(string: address)), type: .other)
        let (policy, _) = await session.webView(session.makeWebView(), decidePolicyFor: action, preferences: WKWebpagePreferences())
        #expect(policy == .cancel)
    }

    @Test(arguments: ["twitter://timeline", "x-safari-https://x.com/i/flow/login"])
    func appLinksNeverReplaceTheTab(address: String) async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let action = NavigationAction(url: try #require(URL(string: address)), type: .linkActivated)
        let (policy, _) = await session.webView(session.makeWebView(), decidePolicyFor: action, preferences: WKWebpagePreferences())
        #expect(policy == .cancel)
    }

    @Test func otherAppsOpenAfterThePersonSaysSo() throws {
        let maps = try #require(URL(string: "maps://?q=coffee"))
        let phone = try #require(URL(string: "tel:5550100"))
        #expect(TabSession.outsideLink(maps, tapped: true, mainFrame: true, agentDriving: false) == .ask)
        #expect(TabSession.outsideLink(maps, tapped: false, mainFrame: true, agentDriving: false) == .ask)
        #expect(TabSession.outsideLink(maps, tapped: false, mainFrame: false, agentDriving: false) == .ignore)
        #expect(TabSession.outsideLink(maps, tapped: true, mainFrame: true, agentDriving: true) == .ignore)
        #expect(TabSession.outsideLink(phone, tapped: true, mainFrame: true, agentDriving: false) == .open)
        #expect(TabSession.outsideLink(phone, tapped: false, mainFrame: true, agentDriving: false) == .ignore)
        #expect(TabSession.outsideLink(phone, tapped: true, mainFrame: true, agentDriving: true) == .open)
    }

    @Test func outsideLinksThatActAskFirst() throws {
        #expect(AppModel.action(of: try #require(URL(string: "aux://ask?q=Plan%20my%20week"))) == "Ask: “Plan my week”")
        #expect(AppModel.action(of: try #require(URL(string: "aux://search?q=weather&go=1"))) == "Search for “weather”")
        #expect(AppModel.action(of: try #require(URL(string: "aux://search?q=weather"))) == nil)
        #expect(AppModel.action(of: try #require(URL(string: "aux://new-tab"))) == nil)
        let model = AppModel()
        // Settings persist between models, so the test sets the default it checks and leaves it that way.
        model.settings.confirmOutsideLinks = true
        defer { model.settings.confirmOutsideLinks = true }
        model.handle(try #require(URL(string: "aux://browse?q=cheap%20flights")), from: .outside)
        #expect(model.outsideLink?.action == "Browse for “cheap flights”")
        #expect(model.browseRuns.isEmpty)
        // Filling in stays silent, and a person who turned the confirm off has the link run at once.
        let quiet = AppModel()
        quiet.handle(try #require(URL(string: "aux://search?q=weather")), from: .outside)
        #expect(quiet.outsideLink == nil)
        quiet.settings.confirmOutsideLinks = false
        quiet.handle(try #require(URL(string: "aux://browse?q=cheap%20flights")), from: .outside)
        #expect(quiet.outsideLink == nil)
        #expect(quiet.tabs.contains { $0.kind == .browse(query: "cheap flights") })
        for tab in quiet.tabs { quiet.close(tab.id) }
        quiet.settings.confirmOutsideLinks = true
    }

    @Test func universalLinksFollowTheSitesChoice() {
        var site = SiteSettings()
        #expect(!TabSession.keepsInAux(site, agentDriving: false))
        #expect(TabSession.keepsInAux(site, agentDriving: true))
        site.openInApps = false
        #expect(TabSession.keepsInAux(site, agentDriving: false))
    }

    @Test(arguments: [WKNavigationType.other, .formSubmitted, .backForward, .reload, .formResubmitted])
    func allowsWebNavigationAndSignInForms(type: WKNavigationType) async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let action = NavigationAction(url: try #require(URL(string: "https://x.com/i/flow/login")), type: type)
        let preferences = WKWebpagePreferences()
        let (policy, returnedPreferences) = await session.webView(session.makeWebView(), decidePolicyFor: action, preferences: preferences)
        #expect(policy == .allow)
        #expect(returnedPreferences === preferences)
    }

    @Test func contextMenuCommitOpensWebLinksHereAndAppLinksInTheirApps() throws {
        let web = try #require(URL(string: "https://example.com/article"))
        let mail = try #require(URL(string: "mailto:test@example.com"))
        let phone = try #require(URL(string: "tel:5550100"))
        let message = try #require(URL(string: "sms:5550100"))
        let app = try #require(URL(string: "twitter://timeline"))
        #expect(TabSession.contextMenuCommit(for: web) == .openInTab(web))
        #expect(TabSession.contextMenuCommit(for: mail) == .openExternally(mail))
        #expect(TabSession.contextMenuCommit(for: phone) == .openExternally(phone))
        #expect(TabSession.contextMenuCommit(for: message) == .openExternally(message))
        #expect(TabSession.contextMenuCommit(for: app) == .openExternally(app))
        #expect(TabSession.contextMenuCommit(for: URL(string: "javascript:void(0)")) == nil)
        #expect(TabSession.contextMenuCommit(for: nil) == nil)
    }

    @Test func tappedLinksStayInAuxWhenTheSiteSaysSo() async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let webView = session.makeWebView()
        let capture = FrameCapture()
        webView.navigationDelegate = capture
        webView.loadHTMLString("<html><body>Login</body></html>", baseURL: nil)
        for _ in 0..<50 where capture.frame == nil {
            try await Task.sleep(for: .milliseconds(100))
        }
        webView.navigationDelegate = session
        let frame = try #require(capture.frame)
        let action = NavigationAction(url: try #require(URL(string: "https://x.com/i/flow/login")), type: .linkActivated, frame: frame)
        let (opensApp, _) = await session.webView(webView, decidePolicyFor: action, preferences: WKWebpagePreferences())
        #expect(opensApp == .allow)
        session.callbacks.siteSettings = { _ in var site = SiteSettings(); site.openInApps = false; return site }
        let (policy, _) = await session.webView(webView, decidePolicyFor: action, preferences: WKWebpagePreferences())
        #expect(policy == .cancel)
        #expect(webView.isLoading)
    }

    @Test func leavesNewWindowLinksForTheTabDelegate() async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        let popup = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { popup.tearDown(); session.tearDown() }
        let url = try #require(URL(string: "https://x.com/i/flow/login"))
        let action = NavigationAction(url: url, type: .linkActivated, frame: nil)
        let webView = session.makeWebView()
        var openedURL: URL?
        var suppliedConfiguration: WKWebViewConfiguration?
        session.callbacks.createWindow = { url, configuration in
            openedURL = url
            suppliedConfiguration = configuration
            return popup.makeWebView(configuration: configuration)
        }
        let (policy, _) = await session.webView(webView, decidePolicyFor: action, preferences: WKWebpagePreferences())
        #expect(policy == .allow)
        let configuration = webView.configuration
        let opened = session.webView(webView, createWebViewWith: configuration, for: action, windowFeatures: WKWindowFeatures())
        #expect(opened === popup.webView)
        #expect(suppliedConfiguration === configuration)
        #expect(opened?.configuration.websiteDataStore === configuration.websiteDataStore)
        #expect(opened?.isLoading == false)
        #expect(openedURL == url)
    }

    @Test func popupCanCommunicateWithItsOpenerAndClose() async throws {
        let blank = URL(string: "about:blank")!
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(blank)))
        let popup = TabSession(tab: SavedTab(spaceID: "test", kind: .web(blank)))
        defer { popup.tearDown(); session.tearDown() }
        let configuration = WKWebViewConfiguration()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        let webView = session.makeWebView(configuration: configuration)
        session.callbacks.createWindow = { _, configuration in popup.makeWebView(configuration: configuration) }
        var didClose = false
        popup.callbacks.closeWindow = { didClose = true }
        webView.loadHTMLString("<html><body id='fixture'>Sign-in</body></html>", baseURL: nil)
        for _ in 0..<50 {
            if (try? await webView.evaluateJavaScript("Boolean(document.getElementById('fixture'))")) as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        let result = try await webView.evaluateJavaScript("""
        (() => {
          const popup = window.open('about:blank', 'aux-auth-test');
          if (!popup) return 'blocked';
          popup.opener.authResult = 'signed-in';
          popup.close();
          return window.authResult;
        })()
        """) as? String
        #expect(result == "signed-in")
        for _ in 0..<50 where !didClose { try await Task.sleep(for: .milliseconds(100)) }
        #expect(didClose)
    }

    @Test func mobileBrowserIdentityAndPersistentStorage() async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let webView = session.makeWebView()
        #expect(webView.configuration.websiteDataStore === WKWebsiteDataStore.default())
        let agent = try #require(try await webView.evaluateJavaScript("navigator.userAgent") as? String)
        #expect(agent.contains("Version/"))
        #expect(agent.contains("Safari/"))
        #expect(agent.contains("Aux/"))
    }

    @Test func popupKeepsOriginalFormPost() async throws {
        let blank = URL(string: "about:blank")!
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(blank)))
        let popup = TabSession(tab: SavedTab(spaceID: "test", kind: .web(blank)))
        defer { popup.tearDown(); session.tearDown() }
        let configuration = WKWebViewConfiguration()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        let webView = session.makeWebView(configuration: configuration)
        let capture = RequestCapture()
        session.callbacks.createWindow = { _, configuration in
            let view = popup.makeWebView(configuration: configuration)
            view.navigationDelegate = capture
            return view
        }
        webView.loadHTMLString("""
        <form id="fixture" method="post" action="https://signin.example.test/callback" target="aux-auth-post">
          <input name="test" value="dummy">
        </form>
        """, baseURL: nil)
        for _ in 0..<50 {
            if (try? await webView.evaluateJavaScript("Boolean(document.getElementById('fixture'))")) as? Bool == true { break }
            try await Task.sleep(for: .milliseconds(100))
        }
        _ = try await webView.evaluateJavaScript("document.getElementById('fixture').submit()")
        for _ in 0..<50 where capture.request == nil { try await Task.sleep(for: .milliseconds(100)) }
        let request = try #require(capture.request)
        #expect(request.httpMethod == "POST")
        #expect(request.url?.host() == "signin.example.test")
    }

    @Test func canPauseAndRestoreCookieBannerRules() async throws {
        await ContentBlocker.shared.prepare()
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let view = session.makeWebView()
        for paused in [false, true, false] {
            session.callbacks.siteSettings = { _ in SiteSettings(bypassContentBlockers: paused) }
            ContentBlocker.shared.apply(to: view, settings: SiteSettings(bypassContentBlockers: paused))
            let marker = UUID().uuidString
            view.loadHTMLString("<div class='cookie-banner' id='fixture' data-marker='\(marker)'>Consent</div>", baseURL: URL(string: "https://example.test"))
            for _ in 0..<50 {
                if (try? await view.evaluateJavaScript("document.getElementById('fixture')?.dataset.marker")) as? String == marker { break }
                try await Task.sleep(for: .milliseconds(100))
            }
            let display = try await view.evaluateJavaScript("getComputedStyle(document.getElementById('fixture')).display") as? String
            #expect(display == (paused ? "block" : "none"))
        }
    }

    @Test func desktopModeUsesDesktopIdentity() async throws {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        session.callbacks.siteSettings = { _ in SiteSettings(desktopSite: true) }
        let webView = session.makeWebView()
        let agent = try #require(try await webView.evaluateJavaScript("navigator.userAgent") as? String)
        #expect(agent.contains("Macintosh"))
        #expect(!agent.contains("Mobile/"))
        #expect(agent.contains("Aux/"))
    }

    @Test func changingDarkPagePreservesOtherScripts() {
        let session = TabSession(tab: SavedTab(spaceID: "test", kind: .web(URL(string: "about:blank")!)))
        defer { session.tearDown() }
        let view = session.makeWebView()
        let script = WKUserScript(source: "window.loginHelper = true;", injectionTime: .atDocumentStart, forMainFrameOnly: true)
        view.configuration.userContentController.addUserScript(script)
        session.callbacks.darkPage = { _ in true }
        session.applyAppearance()
        #expect(view.configuration.userContentController.userScripts.contains { $0.source == script.source })
        session.callbacks.darkPage = { _ in false }
        session.applyAppearance()
        #expect(view.configuration.userContentController.userScripts.contains { $0.source == script.source })
        #expect(!view.configuration.userContentController.userScripts.contains { $0.source == DarkPage.script })
    }

    @Test func existingSiteSettingsKeepBlockersEnabled() throws {
        let data = Data(#"{"blockAds":true,"blockTrackers":true,"blockCookieBanners":true,"desktopSite":false}"#.utf8)
        let settings = try JSONDecoder().decode(SiteSettings.self, from: data)
        #expect(settings.bypassContentBlockers == nil)
        #expect(settings.blockAds && settings.blockTrackers && settings.blockCookieBanners)
        var paused = settings
        paused.bypassContentBlockers = true
        #expect(try JSONDecoder().decode(SiteSettings.self, from: JSONEncoder().encode(paused)) == paused)
    }
}

@MainActor
private final class NavigationAction: WKNavigationAction {
    private let destination: URLRequest
    private let type: WKNavigationType
    private let frame: WKFrameInfo?

    init(url: URL, type: WKNavigationType, frame: WKFrameInfo? = nil) {
        destination = URLRequest(url: url)
        self.type = type
        self.frame = frame
        super.init()
    }

    override var request: URLRequest { destination }
    override var navigationType: WKNavigationType { type }
    override var targetFrame: WKFrameInfo? { frame }
    override var shouldPerformDownload: Bool { false }
}

@MainActor
private final class FrameCapture: NSObject, WKNavigationDelegate {
    var frame: WKFrameInfo?

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        frame = navigationAction.targetFrame
        return .cancel
    }
}

@MainActor
private final class RequestCapture: NSObject, WKNavigationDelegate {
    var request: URLRequest?

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
        request = navigationAction.request
        return .cancel
    }
}
